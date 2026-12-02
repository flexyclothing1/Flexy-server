import status from "http-status";
import { Prisma } from "../../../generated/prisma/client";
import { TxDirection } from "../../../generated/prisma/enums";
import AppError from "../../errorHelpers/AppError";
import { IQueryParams } from "../../interfaces/query.interface";
import { D, dateRange, getErpSetting, ZERO } from "../../lib/erp";
import { Tx } from "../../lib/inventory";
import { postTransaction, reverseTransactions } from "../../lib/ledger";
import { prisma } from "../../lib/prisma";
import { QueryBuilder } from "../../utils/QueryBuilder";
import { TCreateAccountPayload, TErpSettingPayload, TUpdateAccountPayload } from "./account.validation";

// Serialises account writes so "unique among active" and "exactly one
// default" cannot race between two requests
const lockAccounts = (tx: Tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('money_accounts'))`;

const assertAccountNoFree = async (tx: Tx, accountNo: string, excludeId?: string) => {
  const clash = await tx.moneyAccount.findFirst({
    where: {
      isActive: true,
      accountNo: { equals: accountNo, mode: "insensitive" },
      ...(excludeId && { id: { not: excludeId } }),
    },
    select: { id: true },
  });
  if (clash) throw new AppError(status.CONFLICT, `An account with number "${accountNo}" already exists`);
};

const findOrThrow = async (tx: Tx | typeof prisma, id: string) => {
  const account = await tx.moneyAccount.findUnique({ where: { id } });
  if (!account) throw new AppError(status.NOT_FOUND, "Account not found");
  return account;
};

// The opening balance is a CREDIT dated when the account was created
const postOpening = (tx: Tx, account: { id: string; initialBalance: Prisma.Decimal; createdAt: Date }, userId?: string) =>
  postTransaction(tx, {
    accountId: account.id,
    direction: TxDirection.CREDIT,
    amount: account.initialBalance,
    date: account.createdAt,
    sourceType: "OPENING",
    sourceId: account.id,
    note: "Opening balance",
    userId,
  });

// ── Create / update / delete ─────────────────────────────────────────

const createAccount = async (payload: TCreateAccountPayload, userId: string) => {
  return prisma.$transaction(async (tx) => {
    await lockAccounts(tx);
    await assertAccountNoFree(tx, payload.accountNo);

    // The first account becomes the default
    const hasDefault = await tx.moneyAccount.count({ where: { isActive: true, isDefault: true } });
    const account = await tx.moneyAccount.create({
      data: { ...payload, initialBalance: D(payload.initialBalance), isDefault: hasDefault === 0 },
    });
    await postOpening(tx, account, userId);
    return tx.moneyAccount.findUniqueOrThrow({ where: { id: account.id } });
  });
};

const updateAccount = async (id: string, payload: TUpdateAccountPayload, userId: string) => {
  return prisma.$transaction(async (tx) => {
    await lockAccounts(tx);
    const existing = await findOrThrow(tx, id);

    const willBeActive = payload.isActive ?? existing.isActive;
    if (willBeActive) await assertAccountNoFree(tx, payload.accountNo ?? existing.accountNo, id);

    const account = await tx.moneyAccount.update({
      where: { id },
      data: {
        ...payload,
        ...(payload.initialBalance !== undefined && { initialBalance: D(payload.initialBalance) }),
        // A deactivated account cannot stay the default
        ...(!willBeActive && { isDefault: false }),
      },
    });

    if (payload.initialBalance !== undefined && !D(payload.initialBalance).equals(existing.initialBalance)) {
      await reverseTransactions(tx, "OPENING", id);
      await postOpening(tx, account, userId);
    }

    if (existing.isDefault && !willBeActive) await promoteNextDefault(tx);
    return tx.moneyAccount.findUniqueOrThrow({ where: { id } });
  });
};

const promoteNextDefault = async (tx: Tx) => {
  const next = await tx.moneyAccount.findFirst({
    where: { isActive: true },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  if (next) await tx.moneyAccount.update({ where: { id: next.id }, data: { isDefault: true } });
};

const makeDefault = async (id: string) => {
  return prisma.$transaction(async (tx) => {
    await lockAccounts(tx);
    const account = await findOrThrow(tx, id);
    if (!account.isActive) throw new AppError(status.BAD_REQUEST, "An inactive account cannot be the default");

    await tx.moneyAccount.updateMany({ where: { isDefault: true }, data: { isDefault: false } });
    return tx.moneyAccount.update({ where: { id }, data: { isDefault: true } });
  });
};

// Soft delete: history keeps pointing at the account
const deleteAccount = async (id: string) => {
  return prisma.$transaction(async (tx) => {
    await lockAccounts(tx);
    const account = await findOrThrow(tx, id);
    const updated = await tx.moneyAccount.update({ where: { id }, data: { isActive: false, isDefault: false } });
    if (account.isDefault) await promoteNextDefault(tx);
    return updated;
  });
};

// ── Read ─────────────────────────────────────────────────────────────

const getAccounts = async (queryParams: IQueryParams) => {
  const { isActive, ...params } = queryParams;
  return new QueryBuilder(prisma.moneyAccount, { sortBy: "createdAt", sortOrder: "asc", ...params }, {
    searchableFields: ["name", "accountNo", "note"],
  })
    .search()
    .where(isActive === "all" ? {} : { isActive: isActive !== "false" })
    .sort()
    .paginate()
    .execute();
};

// Dropdowns in payment, expense, payroll and transfer forms (default first)
const getAccountOptions = () =>
  prisma.moneyAccount.findMany({
    where: { isActive: true },
    orderBy: [{ isDefault: "desc" }, { name: "asc" }],
    select: { id: true, name: true, accountNo: true, isDefault: true, balance: true },
  });

const getAccountById = (id: string) => findOrThrow(prisma, id);

// One row per active account: credit, debit, balance = credit - debit,
// from the ledger. `cachedBalance` should always equal `balance`.
const getBalanceSheet = async () => {
  const [accounts, sums] = await Promise.all([
    prisma.moneyAccount.findMany({ where: { isActive: true }, orderBy: { createdAt: "asc" } }),
    prisma.accountTransaction.groupBy({ by: ["accountId", "direction"], _sum: { amount: true } }),
  ]);

  const rows = accounts.map((account) => {
    const sumOf = (direction: TxDirection) =>
      D(sums.find((s) => s.accountId === account.id && s.direction === direction)?._sum.amount);
    const credit = sumOf(TxDirection.CREDIT);
    const debit = sumOf(TxDirection.DEBIT);
    return {
      id: account.id,
      name: account.name,
      accountNo: account.accountNo,
      isDefault: account.isDefault,
      credit,
      debit,
      balance: credit.minus(debit),
      cachedBalance: account.balance,
    };
  });

  return {
    rows,
    totals: {
      credit: rows.reduce((s, r) => s.plus(r.credit), ZERO),
      debit: rows.reduce((s, r) => s.plus(r.debit), ZERO),
      balance: rows.reduce((s, r) => s.plus(r.balance), ZERO),
    },
  };
};

const SOURCE_LABELS: Record<string, string> = {
  OPENING: "Opening balance",
  SALE_PAYMENT: "Sale payment",
  SALE_RETURN: "Sale refund",
  PURCHASE_PAYMENT: "Purchase payment",
  PURCHASE_RETURN: "Purchase return refund",
  EXPENSE: "Expense",
  PAYROLL: "Payroll",
  TRANSFER_IN: "Money transfer in",
  TRANSFER_OUT: "Money transfer out",
};

// Chronological ledger of one account with a running balance that starts
// from everything before `from`. ?type=credit|debit hides the other side
// (the running balance still counts both).
const getAccountStatement = async (query: { accountId?: string; from?: string; to?: string; type?: string }) => {
  if (!query.accountId) throw new AppError(status.BAD_REQUEST, "Choose an account");
  const account = await findOrThrow(prisma, query.accountId);
  const range = dateRange(query.from, query.to);

  const [before, rows] = await Promise.all([
    range?.gte
      ? prisma.accountTransaction.groupBy({
          by: ["direction"],
          where: { accountId: account.id, date: { lt: range.gte } },
          _sum: { amount: true },
        })
      : Promise.resolve([]),
    prisma.accountTransaction.findMany({
      where: { accountId: account.id, ...(range && { date: range }) },
      orderBy: [{ date: "asc" }, { createdAt: "asc" }],
    }),
  ]);

  const beforeOf = (direction: TxDirection) => D(before.find((b) => b.direction === direction)?._sum.amount);
  const openingBalance = beforeOf(TxDirection.CREDIT).minus(beforeOf(TxDirection.DEBIT));

  let balance = openingBalance;
  let totalCredit = ZERO;
  let totalDebit = ZERO;
  const entries = rows.map((row) => {
    const credit = row.direction === TxDirection.CREDIT ? row.amount : ZERO;
    const debit = row.direction === TxDirection.DEBIT ? row.amount : ZERO;
    balance = balance.plus(credit).minus(debit);
    totalCredit = totalCredit.plus(credit);
    totalDebit = totalDebit.plus(debit);
    return {
      id: row.id,
      date: row.date,
      reference: row.reference,
      sourceType: row.sourceType,
      sourceId: row.sourceId,
      description: row.note || SOURCE_LABELS[row.sourceType] || row.sourceType,
      credit,
      debit,
      balance,
    };
  });

  const type = query.type?.toLowerCase();
  return {
    account: { id: account.id, name: account.name, accountNo: account.accountNo },
    openingBalance,
    entries:
      type === "credit"
        ? entries.filter((e) => e.credit.gt(0))
        : type === "debit"
          ? entries.filter((e) => e.debit.gt(0))
          : entries,
    totalCredit,
    totalDebit,
    closingBalance: balance,
  };
};

// ── ERP settings ─────────────────────────────────────────────────────

const getSettings = () => getErpSetting();

const updateSettings = async (payload: TErpSettingPayload) => {
  const current = await getErpSetting();
  let paymentAccounts: Record<string, string> | undefined;
  if (payload.paymentAccounts) {
    const merged = { ...((current.paymentAccounts as Record<string, string>) ?? {}) };
    for (const [key, accountId] of Object.entries(payload.paymentAccounts)) {
      if (accountId) merged[key.toUpperCase()] = accountId;
      else delete merged[key.toUpperCase()];
    }
    const ids = Object.values(merged);
    const found = await prisma.moneyAccount.count({ where: { id: { in: ids }, isActive: true } });
    if (found !== new Set(ids).size) throw new AppError(status.BAD_REQUEST, "A mapped account is missing or inactive");
    paymentAccounts = merged;
  }

  return prisma.erpSetting.update({
    where: { id: "default" },
    data: {
      ...(payload.staffAccess && { staffAccess: payload.staffAccess }),
      ...(payload.hrmCheckIn && { hrmCheckIn: payload.hrmCheckIn }),
      ...(payload.hrmCheckOut && { hrmCheckOut: payload.hrmCheckOut }),
      ...(paymentAccounts && { paymentAccounts }),
    },
  });
};

export const AccountService = {
  createAccount,
  updateAccount,
  makeDefault,
  deleteAccount,
  getAccounts,
  getAccountOptions,
  getAccountById,
  getBalanceSheet,
  getAccountStatement,
  getSettings,
  updateSettings,
};
