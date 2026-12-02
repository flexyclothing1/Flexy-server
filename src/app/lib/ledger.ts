// The only place that changes money. Every money event writes an
// AccountTransaction row (the ledger) and keeps the cached
// MoneyAccount.balance in step inside the caller's transaction.
//   CREDIT = money in  (opening balance, sale payment, purchase return refund, transfer in)
//   DEBIT  = money out (purchase payment, sale refund, expense, payroll, transfer out)
// Editing a document is always: reverseTransactions(old) then post the new values.
import status from "http-status";
import { Prisma } from "../../generated/prisma/client";
import { TxDirection } from "../../generated/prisma/enums";
import AppError from "../errorHelpers/AppError";
import type { Tx } from "./inventory";

export type MoneySourceType =
  | "OPENING"
  | "SALE_PAYMENT"
  | "SALE_RETURN"
  | "PURCHASE_PAYMENT"
  | "PURCHASE_RETURN"
  | "EXPENSE"
  | "PAYROLL"
  | "TRANSFER_IN"
  | "TRANSFER_OUT";

export interface PostTransactionInput {
  accountId: string;
  direction: TxDirection;
  amount: Prisma.Decimal | number | string;
  date: Date;
  sourceType: MoneySourceType;
  sourceId: string;
  reference?: string | null;
  note?: string | null;
  userId?: string | null;
}

export const postTransaction = async (tx: Tx, input: PostTransactionInput) => {
  const amount = new Prisma.Decimal(input.amount).toDecimalPlaces(2);
  if (amount.isNegative()) throw new AppError(status.BAD_REQUEST, "Amount cannot be negative");
  if (amount.isZero()) return null;

  await tx.moneyAccount.update({
    where: { id: input.accountId },
    data: {
      balance: input.direction === TxDirection.CREDIT ? { increment: amount } : { decrement: amount },
    },
  });

  return tx.accountTransaction.create({
    data: {
      accountId: input.accountId,
      direction: input.direction,
      amount,
      date: input.date,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      reference: input.reference ?? null,
      note: input.note ?? null,
      createdById: input.userId ?? null,
    },
  });
};

// Undoes every posting of a document and deletes those ledger rows
export const reverseTransactions = async (tx: Tx, sourceType: MoneySourceType, sourceId: string) => {
  const rows = await tx.accountTransaction.findMany({ where: { sourceType, sourceId } });

  for (const row of rows) {
    await tx.moneyAccount.update({
      where: { id: row.accountId },
      data: {
        balance: row.direction === TxDirection.CREDIT ? { decrement: row.amount } : { increment: row.amount },
      },
    });
  }
  if (rows.length > 0) {
    await tx.accountTransaction.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
  }
  return rows;
};

export const assertActiveAccount = async (tx: Tx, id: string) => {
  const account = await tx.moneyAccount.findUnique({
    where: { id },
    select: { id: true, name: true, isActive: true },
  });
  if (!account) throw new AppError(status.BAD_REQUEST, "The selected account no longer exists");
  if (!account.isActive) throw new AppError(status.BAD_REQUEST, `Account "${account.name}" is inactive`);
  return account;
};

export const getDefaultAccountId = async (tx: Tx) => {
  const account = await tx.moneyAccount.findFirst({
    where: { isActive: true },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    select: { id: true },
  });
  return account?.id ?? null;
};
