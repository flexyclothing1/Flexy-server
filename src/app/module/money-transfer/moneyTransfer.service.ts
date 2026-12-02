import status from "http-status";
import z from "zod";
import { TxDirection } from "../../../generated/prisma/enums";
import AppError from "../../errorHelpers/AppError";
import { IQueryParams } from "../../interfaces/query.interface";
import { D, dateRange } from "../../lib/erp";
import { zBusinessDate, zId, zOptionalText, zPositiveMoney } from "../../lib/erpZod";
import { nextReference, parseBusinessDate, Tx } from "../../lib/inventory";
import { assertActiveAccount, postTransaction, reverseTransactions } from "../../lib/ledger";
import { prisma } from "../../lib/prisma";
import { QueryBuilder } from "../../utils/QueryBuilder";

export const moneyTransferZodSchema = z
  .object({
    date: zBusinessDate,
    fromAccountId: zId("Choose the source account"),
    toAccountId: zId("Choose the destination account"),
    amount: zPositiveMoney,
    note: zOptionalText(500),
  })
  .refine((v) => v.fromAccountId !== v.toAccountId, {
    message: "Source and destination must be different accounts",
    path: ["toAccountId"],
  });

type TMoneyTransferPayload = z.infer<typeof moneyTransferZodSchema>;

// Posts TRANSFER_OUT (debit) on the source and TRANSFER_IN (credit) on the destination
const post = async (
  tx: Tx,
  transfer: { id: string; referenceNo: string; date: Date; fromAccountId: string; toAccountId: string },
  payload: TMoneyTransferPayload,
  userId: string,
) => {
  const [from, to] = await Promise.all([
    assertActiveAccount(tx, payload.fromAccountId),
    assertActiveAccount(tx, payload.toAccountId),
  ]);
  const common = { amount: payload.amount, date: transfer.date, reference: transfer.referenceNo, userId };
  await postTransaction(tx, {
    ...common,
    accountId: from.id,
    direction: TxDirection.DEBIT,
    sourceType: "TRANSFER_OUT",
    sourceId: transfer.id,
    note: `Transfer to ${to.name}`,
  });
  await postTransaction(tx, {
    ...common,
    accountId: to.id,
    direction: TxDirection.CREDIT,
    sourceType: "TRANSFER_IN",
    sourceId: transfer.id,
    note: `Transfer from ${from.name}`,
  });
};

const unpost = async (tx: Tx, id: string) => {
  await reverseTransactions(tx, "TRANSFER_OUT", id);
  await reverseTransactions(tx, "TRANSFER_IN", id);
};

const include = {
  fromAccount: { select: { id: true, name: true, accountNo: true } },
  toAccount: { select: { id: true, name: true, accountNo: true } },
  createdBy: { select: { id: true, name: true } },
};

const createTransfer = (payload: TMoneyTransferPayload, userId: string) =>
  prisma.$transaction(async (tx) => {
    const transfer = await tx.moneyTransfer.create({
      data: {
        referenceNo: await nextReference(tx, "mtr"),
        date: parseBusinessDate(payload.date),
        fromAccountId: payload.fromAccountId,
        toAccountId: payload.toAccountId,
        amount: D(payload.amount),
        note: payload.note,
        createdById: userId,
      },
    });
    await post(tx, transfer, payload, userId);
    return tx.moneyTransfer.findUniqueOrThrow({ where: { id: transfer.id }, include });
  });

const updateTransfer = (id: string, payload: TMoneyTransferPayload, userId: string) =>
  prisma.$transaction(async (tx) => {
    const existing = await tx.moneyTransfer.findUnique({ where: { id } });
    if (!existing) throw new AppError(status.NOT_FOUND, "Money transfer not found");

    await unpost(tx, id);
    const transfer = await tx.moneyTransfer.update({
      where: { id },
      data: {
        date: parseBusinessDate(payload.date),
        fromAccountId: payload.fromAccountId,
        toAccountId: payload.toAccountId,
        amount: D(payload.amount),
        note: payload.note,
      },
    });
    await post(tx, transfer, payload, userId);
    return tx.moneyTransfer.findUniqueOrThrow({ where: { id }, include });
  });

const deleteTransfer = (id: string) =>
  prisma.$transaction(async (tx) => {
    const existing = await tx.moneyTransfer.findUnique({ where: { id } });
    if (!existing) throw new AppError(status.NOT_FOUND, "Money transfer not found");
    await unpost(tx, id);
    await tx.moneyTransfer.delete({ where: { id } });
    return existing;
  });

// ?accountId (either side), ?from&to
const getTransfers = (queryParams: IQueryParams) => {
  const { accountId, from, to, ...params } = queryParams;
  const range = dateRange(from, to);
  return new QueryBuilder(prisma.moneyTransfer, { sortBy: "date", ...params }, {
    searchableFields: ["referenceNo", "note"],
  })
    .search()
    .where({
      ...(accountId && { OR: [{ fromAccountId: accountId }, { toAccountId: accountId }] }),
      ...(range && { date: range }),
    })
    .include(include)
    .sort()
    .paginate()
    .execute();
};

const getTransferById = async (id: string) => {
  const transfer = await prisma.moneyTransfer.findUnique({ where: { id }, include });
  if (!transfer) throw new AppError(status.NOT_FOUND, "Money transfer not found");
  return transfer;
};

export const MoneyTransferService = { createTransfer, updateTransfer, deleteTransfer, getTransfers, getTransferById };
