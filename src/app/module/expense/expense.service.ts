import { randomInt } from "crypto";
import status from "http-status";
import { Prisma } from "../../../generated/prisma/client";
import { TxDirection } from "../../../generated/prisma/enums";
import AppError from "../../errorHelpers/AppError";
import { IQueryParams } from "../../interfaces/query.interface";
import { IRequestUser } from "../../interfaces/requestUser";
import { D, dateRange, scopeWhere } from "../../lib/erp";
import { assertActiveWarehouses, nextReference, parseBusinessDate, Tx } from "../../lib/inventory";
import { assertActiveAccount, getDefaultAccountId, postTransaction, reverseTransactions } from "../../lib/ledger";
import { prisma } from "../../lib/prisma";
import { normaliseCsvHeader, parseCsv } from "../../utils/csv";
import { sumByPeriod } from "../../utils/periodSummary";
import { QueryBuilder } from "../../utils/QueryBuilder";
import { ShopService } from "../shop/shop.service";
import { TCreateExpensePayload, TUpdateExpensePayload } from "./expense.validation";

// ── Expense categories ───────────────────────────────────────────────

const lockCategories = (tx: Tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('expense_categories'))`;

const generateCode = () => String(randomInt(0, 100_000_000)).padStart(8, "0");

// Code is unique among active categories
const assertCodeFree = async (tx: Tx, code: string, excludeId?: string) => {
  const clash = await tx.expenseCategory.findFirst({
    where: { isActive: true, code: { equals: code, mode: "insensitive" }, ...(excludeId && { id: { not: excludeId } }) },
    select: { id: true },
  });
  if (clash) throw new AppError(status.CONFLICT, `An expense category with code "${code}" already exists`);
};

const freeCode = async (tx: Tx) => {
  for (let i = 0; i < 20; i++) {
    const code = generateCode();
    if (!(await tx.expenseCategory.findFirst({ where: { isActive: true, code }, select: { id: true } }))) return code;
  }
  throw new AppError(status.INTERNAL_SERVER_ERROR, "Could not generate a free category code");
};

const createCategory = async (payload: { name: string; code?: string }) => {
  const shopId = await ShopService.getDefaultShopId();
  return prisma.$transaction(async (tx) => {
    await lockCategories(tx);
    const code = payload.code ?? (await freeCode(tx));
    await assertCodeFree(tx, code);
    return tx.expenseCategory.create({ data: { name: payload.name, code, shopId } });
  });
};

const getMyCategories = async (queryParams: IQueryParams) => {
  return new QueryBuilder(prisma.expenseCategory, queryParams, {
    searchableFields: ["name", "code"],
    filterableFields: ["isActive"],
  })
    .search()
    .filter()
    .sort()
    .paginate()
    .execute();
};

const updateCategory = async (id: string, payload: { name?: string; code?: string; isActive?: boolean }) => {
  return prisma.$transaction(async (tx) => {
    await lockCategories(tx);
    const category = await tx.expenseCategory.findUnique({ where: { id } });
    if (!category) throw new AppError(status.NOT_FOUND, "Expense category not found");
    if (payload.isActive ?? category.isActive) await assertCodeFree(tx, payload.code ?? category.code, id);
    return tx.expenseCategory.update({ where: { id }, data: payload });
  });
};

// Soft delete: old expenses keep their category
const deleteCategory = async (id: string) => {
  const category = await prisma.expenseCategory.findUnique({ where: { id } });
  if (!category) throw new AppError(status.NOT_FOUND, "Expense category not found");
  await prisma.expenseCategory.update({ where: { id }, data: { isActive: false } });
  return { message: "Expense category deactivated" };
};

const bulkDeleteCategories = async (ids: string[]) => {
  const result = await prisma.expenseCategory.updateMany({
    where: { id: { in: ids }, isActive: true },
    data: { isActive: false },
  });
  return { deactivated: result.count };
};

// CSV columns: code, name. Upserts by code (an empty code is generated) and
// activates the category. Returns one result per row.
const importCategories = async (file: Express.Multer.File | undefined) => {
  if (!file) throw new AppError(status.BAD_REQUEST, "CSV file is required");
  const [header, ...rows] = parseCsv(file.buffer.toString("utf8"));
  if (!header) throw new AppError(status.BAD_REQUEST, "The CSV file is empty");
  if (rows.length > 1000) throw new AppError(status.BAD_REQUEST, "Import at most 1000 rows at a time");

  const keys = header.map(normaliseCsvHeader);
  if (!keys.includes("name")) throw new AppError(status.BAD_REQUEST, 'Missing column "name" in the CSV header');
  const shopId = await ShopService.getDefaultShopId();

  const results: { row: number; name?: string; status: "created" | "updated" | "error"; message?: string }[] = [];
  await prisma.$transaction(
    async (tx) => {
      await lockCategories(tx);
      for (const [index, cells] of rows.entries()) {
        const record = Object.fromEntries(keys.map((key, i) => [key, (cells[i] ?? "").trim()]));
        const line = index + 2;
        if (!record.name) {
          results.push({ row: line, status: "error", message: "name is required" });
          continue;
        }
        if (record.code && !/^[A-Za-z0-9-]{1,20}$/.test(record.code)) {
          results.push({ row: line, name: record.name, status: "error", message: "Invalid code" });
          continue;
        }
        const existing = record.code
          ? await tx.expenseCategory.findFirst({
              where: { code: { equals: record.code, mode: "insensitive" } },
              orderBy: [{ isActive: "desc" }, { updatedAt: "desc" }],
            })
          : null;
        if (existing) {
          await tx.expenseCategory.update({ where: { id: existing.id }, data: { name: record.name, isActive: true } });
          results.push({ row: line, name: record.name, status: "updated" });
        } else {
          const code = record.code || (await freeCode(tx));
          await tx.expenseCategory.create({ data: { name: record.name, code, shopId } });
          results.push({ row: line, name: record.name, status: "created" });
        }
      }
    },
    { timeout: 60_000 },
  );

  return {
    total: results.length,
    created: results.filter((r) => r.status === "created").length,
    updated: results.filter((r) => r.status === "updated").length,
    failed: results.filter((r) => r.status === "error").length,
    results,
  };
};

// ── Expenses ─────────────────────────────────────────────────────────

// "YYYY-MM-DD" is a business date; a full timestamp is kept as is
const toDate = (value: string) => (value.length === 10 ? parseBusinessDate(value) : new Date(value));

const expenseInclude = {
  category: { select: { id: true, name: true, code: true } },
  account: { select: { id: true, name: true, accountNo: true } },
  warehouse: { select: { id: true, name: true } },
  createdBy: { select: { id: true, name: true } },
};

// Every expense debits its account (sourceType EXPENSE)
const postExpense = (
  tx: Tx,
  expense: { id: string; referenceNo: string; name: string; amount: Prisma.Decimal; date: Date; accountId: string | null },
  userId: string | null,
) =>
  expense.accountId
    ? postTransaction(tx, {
        accountId: expense.accountId,
        direction: TxDirection.DEBIT,
        amount: expense.amount,
        date: expense.date,
        sourceType: "EXPENSE",
        sourceId: expense.id,
        reference: expense.referenceNo,
        note: `Expense: ${expense.name}`,
        userId,
      })
    : null;

const resolveRefs = async (
  tx: Tx,
  data: { categoryId?: string; accountId?: string | null; warehouseId?: string | null },
) => {
  if (data.categoryId) {
    const category = await tx.expenseCategory.findUnique({ where: { id: data.categoryId } });
    if (!category) throw new AppError(status.BAD_REQUEST, "Invalid expense category");
  }
  if (data.accountId) await assertActiveAccount(tx, data.accountId);
  if (data.warehouseId) await assertActiveWarehouses(tx, [data.warehouseId]);
};

const createExpense = async (payload: TCreateExpensePayload, userId: string) => {
  const shopId = await ShopService.getDefaultShopId();
  return prisma.$transaction(async (tx) => {
    const accountId = payload.accountId || (await getDefaultAccountId(tx));
    if (!accountId) throw new AppError(status.BAD_REQUEST, "Create a money account first (Accounting > Accounts)");
    await resolveRefs(tx, { ...payload, accountId });

    const expense = await tx.expense.create({
      data: {
        referenceNo: await nextReference(tx, "er"),
        name: payload.name,
        amount: D(payload.amount),
        note: payload.note,
        date: toDate(payload.date),
        categoryId: payload.categoryId,
        accountId,
        warehouseId: payload.warehouseId || null,
        shopId,
        createdById: userId,
      },
    });
    await postExpense(tx, expense, userId);
    return tx.expense.findUniqueOrThrow({ where: { id: expense.id }, include: expenseInclude });
  });
};

const getMyExpenses = async (
  queryParams: IQueryParams & { startDate?: string; endDate?: string },
  user?: IRequestUser,
) => {
  const { startDate, endDate, from, to, accountId, warehouseId, ...rest } = queryParams;
  const range = dateRange(from ?? startDate?.slice(0, 10), to ?? endDate?.slice(0, 10));

  return new QueryBuilder(prisma.expense, { sortBy: "date", ...rest }, {
    searchableFields: ["name", "note", "referenceNo"],
    filterableFields: ["categoryId"],
  })
    .search()
    .filter()
    .where({
      ...(range && { date: range }),
      ...(accountId && { accountId }),
      ...(warehouseId && { warehouseId }),
      ...(await scopeWhere(user)),
    })
    .sort()
    .paginate()
    .include(expenseInclude)
    .execute();
};

// Edit = undo the old posting, then post the new values
const updateExpense = async (id: string, payload: TUpdateExpensePayload, userId: string) => {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.expense.findUnique({ where: { id } });
    if (!existing) throw new AppError(status.NOT_FOUND, "Expense not found");
    await resolveRefs(tx, payload);

    await reverseTransactions(tx, "EXPENSE", id);
    const expense = await tx.expense.update({
      where: { id },
      data: {
        ...(payload.name !== undefined && { name: payload.name }),
        ...(payload.amount !== undefined && { amount: D(payload.amount) }),
        ...(payload.note !== undefined && { note: payload.note }),
        ...(payload.date !== undefined && { date: toDate(payload.date) }),
        ...(payload.categoryId !== undefined && { categoryId: payload.categoryId }),
        ...(payload.accountId !== undefined && { accountId: payload.accountId || existing.accountId }),
        ...(payload.warehouseId !== undefined && { warehouseId: payload.warehouseId || null }),
      },
    });
    await postExpense(tx, expense, userId);
    return tx.expense.findUniqueOrThrow({ where: { id }, include: expenseInclude });
  });
};

const deleteExpense = async (id: string) => {
  return prisma.$transaction(async (tx) => {
    const expense = await tx.expense.findUnique({ where: { id } });
    if (!expense) throw new AppError(status.NOT_FOUND, "Expense not found");
    await reverseTransactions(tx, "EXPENSE", id);
    await tx.expense.delete({ where: { id } });
    return { message: "Expense deleted successfully" };
  });
};

const getExpenseReportSummary = async () => {
  const shopId = await ShopService.getDefaultShopId();
  const expenses = await prisma.expense.findMany({ where: { shopId }, select: { amount: true, date: true } });
  return sumByPeriod(expenses.map((expense) => ({ amount: Number(expense.amount), date: expense.date })));
};

export const ExpenseService = {
  createCategory,
  getMyCategories,
  updateCategory,
  deleteCategory,
  bulkDeleteCategories,
  importCategories,
  createExpense,
  getMyExpenses,
  updateExpense,
  deleteExpense,
  getExpenseReportSummary,
};
