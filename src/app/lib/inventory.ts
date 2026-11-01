// The only place that changes stock. Every change writes a StockMovement row
// (the ledger) and keeps three cached totals in step inside the caller's
// transaction:
//   ProductWarehouse.qty   stock of a product / variant in one warehouse
//   ProductVariant.quantity  variant total over all warehouses
//   Product.stock          product total (for a variable product: all variants)
// Editing a document is always: reverseStock(old) then apply the new lines.
import status from "http-status";
import { Prisma } from "../../generated/prisma/client";
import { StockMoveType } from "../../generated/prisma/enums";
import AppError from "../errorHelpers/AppError";

export type Tx = Prisma.TransactionClient;

export interface StockKey {
  productId: string;
  variantId?: string | null;
}

interface MovementSource {
  type: StockMoveType;
  sourceType: string;
  sourceId: string;
  sourceItemId?: string | null;
  unitCost?: Prisma.Decimal | number | null;
  note?: string | null;
  userId?: string | null;
  date?: Date;
}

export interface MoveStockInput extends StockKey, MovementSource {
  warehouseId: string;
  qty: number; // signed: + in, - out
  allowNegative?: boolean;
}

// "" for a simple product, so (productId, variantKey, warehouseId) is unique
export const variantKeyOf = (variantId?: string | null) => variantId ?? "";

const describeItem = async (tx: Tx, { productId, variantId }: StockKey) => {
  const product = await tx.product.findUnique({
    where: { id: productId },
    select: { name: true, variants: variantId ? { where: { id: variantId }, select: { combination: true } } : false },
  });
  const combination = product?.variants?.[0]?.combination;
  return combination ? `${product?.name} (${combination})` : (product?.name ?? "product");
};

const warehouseName = async (tx: Tx, id: string) =>
  (await tx.warehouse.findUnique({ where: { id }, select: { name: true } }))?.name ?? "warehouse";

// Changes the three cached totals; no ledger row. Throws (rolling back the
// transaction) when the warehouse would drop below zero.
const applyToTotals = async (
  tx: Tx,
  { productId, variantId, warehouseId, qty }: StockKey & { warehouseId: string; qty: number },
  allowNegative: boolean,
) => {
  // A deleted variant's stock went with it; undoing an old document that
  // still names it has nothing left to change
  if (variantId && !(await tx.productVariant.findUnique({ where: { id: variantId }, select: { id: true } }))) {
    return;
  }

  const variantKey = variantKeyOf(variantId);
  // Single INSERT .. ON CONFLICT DO UPDATE, so concurrent writers queue on the row lock
  const row = await tx.productWarehouse.upsert({
    where: { productId_variantKey_warehouseId: { productId, variantKey, warehouseId } },
    create: { productId, variantId: variantId ?? null, variantKey, warehouseId, qty },
    update: { qty: { increment: qty } },
  });

  if (row.qty < 0 && !allowNegative) {
    const [item, place] = await Promise.all([
      describeItem(tx, { productId, variantId }),
      warehouseName(tx, warehouseId),
    ]);
    throw new AppError(
      status.BAD_REQUEST,
      `Not enough stock of ${item} in ${place}: ${row.qty - qty} available, ${-qty} needed`,
    );
  }

  if (variantId) {
    await tx.productVariant.update({
      where: { id: variantId },
      data: { quantity: { increment: qty } },
    });
  }
  await tx.product.update({
    where: { id: productId },
    data: { stock: { increment: qty } },
  });
};

export const moveStock = async (tx: Tx, input: MoveStockInput) => {
  if (!Number.isInteger(input.qty)) {
    throw new AppError(status.BAD_REQUEST, "Stock quantities must be whole numbers");
  }
  if (input.qty === 0) return null;

  await applyToTotals(tx, input, input.allowNegative ?? false);

  return tx.stockMovement.create({
    data: {
      date: input.date ?? new Date(),
      type: input.type,
      productId: input.productId,
      variantId: input.variantId ?? null,
      warehouseId: input.warehouseId,
      qty: input.qty,
      unitCost: input.unitCost ?? null,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      sourceItemId: input.sourceItemId ?? null,
      note: input.note ?? null,
      createdById: input.userId ?? null,
    },
  });
};

// Undoes every movement of a document (or of one line in it) and deletes
// those ledger rows. Undoing stock that came in fails when it has already
// been used, unless allowNegative.
export const reverseStock = async (
  tx: Tx,
  sourceType: string,
  sourceId: string,
  options: { sourceItemId?: string; allowNegative?: boolean } = {},
) => {
  const movements = await tx.stockMovement.findMany({
    where: {
      sourceType,
      sourceId,
      ...(options.sourceItemId && { sourceItemId: options.sourceItemId }),
    },
    orderBy: { createdAt: "desc" },
  });

  for (const movement of movements) {
    await applyToTotals(tx, { ...movement, qty: -movement.qty }, options.allowNegative ?? false);
  }

  if (movements.length > 0) {
    await tx.stockMovement.deleteMany({ where: { id: { in: movements.map((m) => m.id) } } });
  }
  return movements;
};

// The fulfilment warehouse. Created on the fly if missing, so checkout can
// never break for lack of a warehouse.
export const getDefaultWarehouseId = async (tx: Tx) => {
  const existing = await tx.warehouse.findFirst({
    where: { isDefault: true, isActive: true },
    select: { id: true },
  });
  if (existing) return existing.id;

  const created = await tx.warehouse.create({
    data: { name: "Main Warehouse", address: "Main store", isDefault: true },
    select: { id: true },
  });
  return created.id;
};

// Takes `qty` (> 0) out of stock without a fixed warehouse (sales, product
// form decreases): the preferred (default) warehouse first, then the ones
// holding the most. Fails when the total is not enough.
export const takeStock = async (
  tx: Tx,
  input: StockKey & MovementSource & { qty: number; preferredWarehouseId?: string },
) => {
  if (!Number.isInteger(input.qty) || input.qty <= 0) {
    throw new AppError(status.BAD_REQUEST, "Quantity must be a whole number above 0");
  }

  const preferredId = input.preferredWarehouseId ?? (await getDefaultWarehouseId(tx));
  const rows = await tx.productWarehouse.findMany({
    where: {
      productId: input.productId,
      variantKey: variantKeyOf(input.variantId),
      qty: { gt: 0 },
    },
    select: { warehouseId: true, qty: true },
  });
  rows.sort(
    (a, b) =>
      Number(b.warehouseId === preferredId) - Number(a.warehouseId === preferredId) || b.qty - a.qty,
  );

  const available = rows.reduce((sum, r) => sum + r.qty, 0);
  if (available < input.qty) {
    const item = await describeItem(tx, input);
    throw new AppError(
      status.BAD_REQUEST,
      `Insufficient stock for ${item}: ${available} available, ${input.qty} needed`,
    );
  }

  let remaining = input.qty;
  for (const row of rows) {
    if (remaining === 0) break;
    const take = Math.min(row.qty, remaining);
    await moveStock(tx, { ...input, warehouseId: row.warehouseId, qty: -take });
    remaining -= take;
  }
};

// Current totals per variantKey of one product, over all warehouses
export const getStockTotals = async (tx: Tx, productId: string) => {
  const rows = await tx.productWarehouse.groupBy({
    by: ["variantKey", "variantId"],
    where: { productId },
    _sum: { qty: true },
  });
  return new Map(
    rows.map((r) => [r.variantKey, { variantId: r.variantId, qty: r._sum.qty ?? 0 }]),
  );
};

// Sets product / variant totals to absolute numbers (product form, low stock
// page). Increases go into the default warehouse, decreases come out like a
// sale. targets: variantKey -> qty. zeroMissing empties every key not in
// targets (variants that were removed, or a simple/variable type switch).
export const setStockTotals = async (
  tx: Tx,
  productId: string,
  targets: Map<string, { variantId: string | null; qty: number }>,
  source: Omit<MovementSource, "type"> & { opening?: boolean; zeroMissing?: boolean },
) => {
  const current = await getStockTotals(tx, productId);
  const keys = new Set([...targets.keys(), ...(source.zeroMissing ? current.keys() : [])]);
  const defaultWarehouseId = await getDefaultWarehouseId(tx);

  for (const key of keys) {
    const target = targets.get(key)?.qty ?? 0;
    const variantId = targets.get(key)?.variantId ?? current.get(key)?.variantId ?? null;
    if (target < 0 || !Number.isInteger(target)) {
      throw new AppError(status.BAD_REQUEST, "Stock must be a whole number of 0 or more");
    }

    const delta = target - (current.get(key)?.qty ?? 0);
    if (delta > 0) {
      await moveStock(tx, {
        ...source,
        productId,
        variantId,
        warehouseId: defaultWarehouseId,
        qty: delta,
        type: source.opening ? StockMoveType.OPENING : StockMoveType.ADJUSTMENT_PLUS,
      });
    } else if (delta < 0) {
      await takeStock(tx, {
        ...source,
        productId,
        variantId,
        qty: -delta,
        type: StockMoveType.ADJUSTMENT_MINUS,
        preferredWarehouseId: defaultWarehouseId,
      });
    }
  }
};

// Checks that every line names an existing product, and a variant of that
// product when one is given (required for variable products)
export const assertStockKeys = async (tx: Tx, lines: StockKey[]) => {
  const productIds = [...new Set(lines.map((l) => l.productId))];
  const products = await tx.product.findMany({
    where: { id: { in: productIds } },
    select: { id: true, name: true, type: true, variants: { select: { id: true } } },
  });
  const byId = new Map(products.map((p) => [p.id, p]));

  for (const line of lines) {
    const product = byId.get(line.productId);
    if (!product) throw new AppError(status.BAD_REQUEST, "A selected product no longer exists");
    if (line.variantId) {
      if (!product.variants.some((v) => v.id === line.variantId)) {
        throw new AppError(status.BAD_REQUEST, `The selected variant of ${product.name} no longer exists`);
      }
    } else if (product.type === "VARIABLE") {
      throw new AppError(status.BAD_REQUEST, `Choose a variant of ${product.name}`);
    }
  }
};

// Daily counter reference: nextReference(tx, "tr") -> "TR-20261030-0001"
export const nextReference = async (tx: Tx, prefix: string) => {
  // Business day in Bangladesh time (UTC+6)
  const day = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString().slice(0, 10).replace(/-/g, "");
  const seq = await tx.documentSequence.upsert({
    where: { prefix_day: { prefix, day } },
    create: { prefix, day, lastNo: 1 },
    update: { lastNo: { increment: 1 } },
  });
  return `${prefix.toUpperCase()}-${day}-${String(seq.lastNo).padStart(4, "0")}`;
};

// ── Helpers for stock documents (transfer, adjustment, stock count) ──

// "2026-10-30" -> start of that day in Bangladesh time
export const parseBusinessDate = (date: string) => {
  const parsed = new Date(`${date}T00:00:00+06:00`);
  if (isNaN(parsed.getTime())) throw new AppError(status.BAD_REQUEST, "Invalid date");
  return parsed;
};

export const assertActiveWarehouses = async (tx: Tx, ids: string[]) => {
  const found = await tx.warehouse.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, isActive: true },
  });
  for (const id of ids) {
    const warehouse = found.find((w) => w.id === id);
    if (!warehouse) throw new AppError(status.BAD_REQUEST, "A selected warehouse no longer exists");
    if (!warehouse.isActive) {
      throw new AppError(status.BAD_REQUEST, `Warehouse "${warehouse.name}" is inactive`);
    }
  }
};

// The same product / variant may appear only once per document
export const assertNoDuplicateLines = (lines: StockKey[]) => {
  const seen = new Set<string>();
  for (const line of lines) {
    const key = `${line.productId}:${variantKeyOf(line.variantId)}`;
    if (seen.has(key)) {
      throw new AppError(status.BAD_REQUEST, "The same product is listed twice. Combine the lines into one.");
    }
    seen.add(key);
  }
};
