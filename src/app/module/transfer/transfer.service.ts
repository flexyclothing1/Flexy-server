import status from "http-status";
import { Prisma } from "../../../generated/prisma/client";
import { StockMoveType, TransferStatus } from "../../../generated/prisma/enums";
import { prisma } from "../../lib/prisma";
import {
  assertActiveWarehouses,
  assertNoDuplicateLines,
  assertStockKeys,
  moveStock,
  nextReference,
  parseBusinessDate,
  reverseStock,
  Tx,
} from "../../lib/inventory";
import AppError from "../../errorHelpers/AppError";
import { IQueryParams } from "../../interfaces/query.interface";
import { QueryBuilder } from "../../utils/QueryBuilder";
import { TTransferPayload } from "./transfer.validation";

const SOURCE = "transfer";

const D = (value: number | Prisma.Decimal) => new Prisma.Decimal(value);
const round2 = (value: Prisma.Decimal) => value.toDecimalPlaces(2);

// Totals are always recomputed here, never trusted from the client.
// line: subtotal = qty x unitCost, tax = subtotal x rate%, total = subtotal + tax
// document: grand total = SUM(line totals) + shipping
const computeTransfer = (payload: TTransferPayload) => {
  const items = payload.items.map((item) => {
    const subtotal = D(item.unitCost).times(item.qty);
    const tax = round2(subtotal.times(item.taxRate).dividedBy(100));
    return {
      productId: item.productId,
      variantId: item.variantId ?? null,
      qty: item.qty,
      netUnitCost: round2(D(item.unitCost)),
      taxRate: D(item.taxRate),
      tax,
      total: round2(subtotal.plus(tax)),
    };
  });

  const totalTax = items.reduce((sum, i) => sum.plus(i.tax), D(0));
  const totalCost = items.reduce((sum, i) => sum.plus(i.total), D(0));
  const shippingCost = round2(D(payload.shippingCost));

  return {
    items,
    totals: {
      itemCount: items.length,
      totalQty: items.reduce((sum, i) => sum + i.qty, 0),
      totalTax,
      totalCost,
      shippingCost,
      grandTotal: totalCost.plus(shippingCost),
    },
  };
};

// PENDING moves nothing; SENT takes stock out of the source; COMPLETED also
// puts it into the destination
const applyTransferStock = async (
  tx: Tx,
  transfer: { id: string; date: Date; status: TransferStatus; fromWarehouseId: string; toWarehouseId: string },
  items: { id: string; productId: string; variantId: string | null; qty: number; netUnitCost: Prisma.Decimal }[],
  userId: string | null,
) => {
  if (transfer.status === TransferStatus.PENDING) return;

  for (const item of items) {
    const common = {
      productId: item.productId,
      variantId: item.variantId,
      unitCost: item.netUnitCost,
      sourceType: SOURCE,
      sourceId: transfer.id,
      sourceItemId: item.id,
      date: transfer.date,
      userId,
    };
    await moveStock(tx, {
      ...common,
      warehouseId: transfer.fromWarehouseId,
      qty: -item.qty,
      type: StockMoveType.TRANSFER_OUT,
    });
    if (transfer.status === TransferStatus.COMPLETED) {
      await moveStock(tx, {
        ...common,
        warehouseId: transfer.toWarehouseId,
        qty: item.qty,
        type: StockMoveType.TRANSFER_IN,
      });
    }
  }
};

const validateLines = async (tx: Tx, payload: TTransferPayload) => {
  assertNoDuplicateLines(payload.items);
  await assertActiveWarehouses(tx, [payload.fromWarehouseId, payload.toWarehouseId]);
  await assertStockKeys(tx, payload.items);
};

// Saves the lines and moves the stock for the given status
const writeTransfer = async (tx: Tx, transferId: string, payload: TTransferPayload, userId: string | null) => {
  const { items, totals } = computeTransfer(payload);

  const transfer = await tx.transfer.update({
    where: { id: transferId },
    data: {
      date: parseBusinessDate(payload.date),
      status: payload.status,
      fromWarehouseId: payload.fromWarehouseId,
      toWarehouseId: payload.toWarehouseId,
      note: payload.note,
      ...totals,
      items: { deleteMany: {}, create: items },
    },
    include: { items: true },
  });

  await applyTransferStock(tx, transfer, transfer.items, userId);
  return transfer;
};

// Undoing stock that already arrived fails when the destination has used it
const withUndoContext = async <T>(action: string, fn: () => Promise<T>) => {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof AppError && error.statusCode === status.BAD_REQUEST && error.message.startsWith("Not enough")) {
      throw new AppError(status.BAD_REQUEST, `Can't ${action} this transfer. ${error.message}`);
    }
    throw error;
  }
};

// ── Create / update / delete ─────────────────────────────────────────

const createTransfer = async (payload: TTransferPayload, userId: string) => {
  return prisma.$transaction(
    async (tx) => {
      await validateLines(tx, payload);
      const { totals } = computeTransfer(payload);

      const transfer = await tx.transfer.create({
        data: {
          referenceNo: await nextReference(tx, "tr"),
          date: parseBusinessDate(payload.date),
          status: payload.status,
          fromWarehouseId: payload.fromWarehouseId,
          toWarehouseId: payload.toWarehouseId,
          note: payload.note,
          createdById: userId,
          ...totals,
        },
      });
      return writeTransfer(tx, transfer.id, payload, userId);
    },
    { timeout: 30_000 },
  );
};

// Edit = undo every old movement, then apply the new lines and status
const updateTransfer = async (id: string, payload: TTransferPayload, userId: string) => {
  return withUndoContext("change", () =>
    prisma.$transaction(
      async (tx) => {
        const existing = await tx.transfer.findUnique({ where: { id }, select: { id: true } });
        if (!existing) throw new AppError(status.NOT_FOUND, "Transfer not found");

        await validateLines(tx, payload);
        await reverseStock(tx, SOURCE, id);
        return writeTransfer(tx, id, payload, userId);
      },
      { timeout: 30_000 },
    ),
  );
};

// Status only (e.g. SENT -> COMPLETED when the goods arrive), lines unchanged
const updateTransferStatus = async (id: string, nextStatus: TransferStatus, userId: string) => {
  return withUndoContext("change", () =>
    prisma.$transaction(
      async (tx) => {
        const transfer = await tx.transfer.findUnique({ where: { id }, include: { items: true } });
        if (!transfer) throw new AppError(status.NOT_FOUND, "Transfer not found");
        if (transfer.status === nextStatus) return transfer;

        await reverseStock(tx, SOURCE, id);
        const updated = await tx.transfer.update({ where: { id }, data: { status: nextStatus } });
        await applyTransferStock(tx, updated, transfer.items, userId);
        return updated;
      },
      { timeout: 30_000 },
    ),
  );
};

const deleteTransfer = async (id: string) => {
  return withUndoContext("delete", () =>
    prisma.$transaction(
      async (tx) => {
        const existing = await tx.transfer.findUnique({ where: { id }, select: { id: true, referenceNo: true } });
        if (!existing) throw new AppError(status.NOT_FOUND, "Transfer not found");

        await reverseStock(tx, SOURCE, id);
        await tx.transfer.delete({ where: { id } });
        return existing;
      },
      { timeout: 30_000 },
    ),
  );
};

// ── Read ─────────────────────────────────────────────────────────────

const listInclude = {
  fromWarehouse: { select: { id: true, name: true } },
  toWarehouse: { select: { id: true, name: true } },
  createdBy: { select: { id: true, name: true } },
};

// ?status, ?warehouseId (from or to), ?from&to (business dates)
const getTransfers = async (queryParams: IQueryParams) => {
  const { warehouseId, from, to, status: statusFilter, ...params } = queryParams;

  const where: Prisma.TransferWhereInput = {
    ...(statusFilter && { status: statusFilter as TransferStatus }),
    ...(warehouseId && { OR: [{ fromWarehouseId: warehouseId }, { toWarehouseId: warehouseId }] }),
    ...((from || to) && {
      date: {
        ...(from && { gte: parseBusinessDate(from) }),
        ...(to && { lt: new Date(parseBusinessDate(to).getTime() + 24 * 60 * 60 * 1000) }),
      },
    }),
  };

  return new QueryBuilder(prisma.transfer, { sortBy: "date", ...params }, {
    searchableFields: ["referenceNo", "note"],
  })
    .search()
    .where(where)
    .include(listInclude)
    .sort()
    .paginate()
    .execute();
};

const getTransferById = async (id: string) => {
  const transfer = await prisma.transfer.findUnique({
    where: { id },
    include: {
      ...listInclude,
      items: {
        include: {
          product: { select: { id: true, name: true, sku: true, images: true } },
          variant: { select: { id: true, combination: true, sku: true } },
        },
      },
    },
  });
  if (!transfer) throw new AppError(status.NOT_FOUND, "Transfer not found");
  return transfer;
};

export const TransferService = {
  createTransfer,
  updateTransfer,
  updateTransferStatus,
  deleteTransfer,
  getTransfers,
  getTransferById,
};
