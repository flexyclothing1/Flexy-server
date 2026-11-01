import status from "http-status";
import { Prisma } from "../../../generated/prisma/client";
import { AdjustmentAction, StockMoveType } from "../../../generated/prisma/enums";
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
import { TAdjustmentPayload } from "./adjustment.validation";

const SOURCE = "adjustment";

// Adjustments change quantity only, never money
const applyAdjustmentStock = async (
  tx: Tx,
  adjustment: { id: string; date: Date; warehouseId: string },
  items: { id: string; productId: string; variantId: string | null; qty: number; action: AdjustmentAction }[],
  userId: string | null,
) => {
  for (const item of items) {
    const add = item.action === AdjustmentAction.ADD;
    await moveStock(tx, {
      productId: item.productId,
      variantId: item.variantId,
      warehouseId: adjustment.warehouseId,
      qty: add ? item.qty : -item.qty,
      type: add ? StockMoveType.ADJUSTMENT_PLUS : StockMoveType.ADJUSTMENT_MINUS,
      sourceType: SOURCE,
      sourceId: adjustment.id,
      sourceItemId: item.id,
      date: adjustment.date,
      userId,
    });
  }
};

const validateLines = async (tx: Tx, payload: TAdjustmentPayload) => {
  assertNoDuplicateLines(payload.items);
  await assertActiveWarehouses(tx, [payload.warehouseId]);
  await assertStockKeys(tx, payload.items);
};

const writeAdjustment = async (tx: Tx, id: string, payload: TAdjustmentPayload, userId: string | null) => {
  const adjustment = await tx.adjustment.update({
    where: { id },
    data: {
      date: parseBusinessDate(payload.date),
      warehouseId: payload.warehouseId,
      note: payload.note,
      itemCount: payload.items.length,
      totalQty: payload.items.reduce((sum, i) => sum + i.qty, 0),
      items: {
        deleteMany: {},
        create: payload.items.map((i) => ({
          productId: i.productId,
          variantId: i.variantId ?? null,
          qty: i.qty,
          action: i.action,
        })),
      },
    },
    include: { items: true },
  });
  await applyAdjustmentStock(tx, adjustment, adjustment.items, userId);
  return adjustment;
};

// Removing stock that was already used fails; say which document
const withUndoContext = async <T>(action: string, fn: () => Promise<T>) => {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof AppError && error.message.startsWith("Not enough")) {
      throw new AppError(status.BAD_REQUEST, `Can't ${action} this adjustment. ${error.message}`);
    }
    throw error;
  }
};

const createAdjustment = async (payload: TAdjustmentPayload, userId: string) => {
  return withUndoContext("save", () =>
    prisma.$transaction(
      async (tx) => {
        await validateLines(tx, payload);

        if (payload.stockCountId) {
          const count = await tx.stockCount.findUnique({ where: { id: payload.stockCountId } });
          if (!count) throw new AppError(status.BAD_REQUEST, "Stock count not found");
          if (count.warehouseId !== payload.warehouseId) {
            throw new AppError(status.BAD_REQUEST, "The adjustment must be for the stock count's warehouse");
          }
          if (count.isAdjusted) {
            throw new AppError(status.BAD_REQUEST, "This stock count has already been adjusted");
          }
        }

        const adjustment = await tx.adjustment.create({
          data: {
            referenceNo: await nextReference(tx, "adr"),
            date: parseBusinessDate(payload.date),
            warehouseId: payload.warehouseId,
            stockCountId: payload.stockCountId ?? null,
            itemCount: 0,
            totalQty: 0,
            createdById: userId,
          },
        });
        const saved = await writeAdjustment(tx, adjustment.id, payload, userId);

        if (payload.stockCountId) {
          await tx.stockCount.update({ where: { id: payload.stockCountId }, data: { isAdjusted: true } });
        }
        return saved;
      },
      { timeout: 30_000 },
    ),
  );
};

// Edit = undo every old movement, then apply the new lines
const updateAdjustment = async (id: string, payload: TAdjustmentPayload, userId: string) => {
  return withUndoContext("change", () =>
    prisma.$transaction(
      async (tx) => {
        const existing = await tx.adjustment.findUnique({ where: { id }, select: { stockCountId: true } });
        if (!existing) throw new AppError(status.NOT_FOUND, "Adjustment not found");

        await validateLines(tx, payload);
        if (existing.stockCountId) {
          const count = await tx.stockCount.findUnique({ where: { id: existing.stockCountId } });
          if (count && count.warehouseId !== payload.warehouseId) {
            throw new AppError(status.BAD_REQUEST, "This adjustment belongs to a stock count; its warehouse can't change");
          }
        }

        await reverseStock(tx, SOURCE, id);
        return writeAdjustment(tx, id, payload, userId);
      },
      { timeout: 30_000 },
    ),
  );
};

const deleteAdjustment = async (id: string) => {
  return withUndoContext("delete", () =>
    prisma.$transaction(
      async (tx) => {
        const existing = await tx.adjustment.findUnique({ where: { id } });
        if (!existing) throw new AppError(status.NOT_FOUND, "Adjustment not found");

        await reverseStock(tx, SOURCE, id);
        await tx.adjustment.delete({ where: { id } });

        // The stock count is open again once none of its adjustments remain
        if (existing.stockCountId) {
          const others = await tx.adjustment.count({ where: { stockCountId: existing.stockCountId } });
          if (others === 0) {
            await tx.stockCount.update({ where: { id: existing.stockCountId }, data: { isAdjusted: false } });
          }
        }
        return existing;
      },
      { timeout: 30_000 },
    ),
  );
};

const listInclude = {
  warehouse: { select: { id: true, name: true } },
  stockCount: { select: { id: true, referenceNo: true } },
  createdBy: { select: { id: true, name: true } },
};

// ?warehouseId, ?from&to (business dates)
const getAdjustments = async (queryParams: IQueryParams) => {
  const { warehouseId, from, to, ...params } = queryParams;

  const where: Prisma.AdjustmentWhereInput = {
    ...(warehouseId && { warehouseId }),
    ...((from || to) && {
      date: {
        ...(from && { gte: parseBusinessDate(from) }),
        ...(to && { lt: new Date(parseBusinessDate(to).getTime() + 24 * 60 * 60 * 1000) }),
      },
    }),
  };

  return new QueryBuilder(prisma.adjustment, { sortBy: "date", ...params }, {
    searchableFields: ["referenceNo", "note"],
  })
    .search()
    .where(where)
    .include(listInclude)
    .sort()
    .paginate()
    .execute();
};

const getAdjustmentById = async (id: string) => {
  const adjustment = await prisma.adjustment.findUnique({
    where: { id },
    include: {
      ...listInclude,
      items: {
        include: {
          product: { select: { id: true, name: true, sku: true, images: true, purchasePrice: true } },
          variant: { select: { id: true, combination: true, sku: true, purchasePrice: true } },
        },
      },
    },
  });
  if (!adjustment) throw new AppError(status.NOT_FOUND, "Adjustment not found");
  return adjustment;
};

export const AdjustmentService = {
  createAdjustment,
  updateAdjustment,
  deleteAdjustment,
  getAdjustments,
  getAdjustmentById,
};
