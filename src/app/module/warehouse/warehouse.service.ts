/* eslint-disable @typescript-eslint/no-explicit-any */
import status from "http-status";
import { Prisma } from "../../../generated/prisma/client";
import { ProductStatus } from "../../../generated/prisma/enums";
import { prisma } from "../../lib/prisma";
import { Tx, variantKeyOf } from "../../lib/inventory";
import AppError from "../../errorHelpers/AppError";
import { IQueryParams } from "../../interfaces/query.interface";
import { QueryBuilder } from "../../utils/QueryBuilder";
import { normaliseCsvHeader, parseCsv } from "../../utils/csv";
import {
  importWarehouseRowZodSchema,
  TCreateWarehousePayload,
  TUpdateWarehousePayload,
} from "./warehouse.validation";

const DEFAULT_LOW_STOCK_THRESHOLD = 5;
const MAX_IMPORT_ROWS = 500;
const MAX_MOVEMENT_ROWS = 2000;

// Serialises warehouse writes so "unique name" and "exactly one default"
// can't race between two requests
const lockWarehouses = (tx: Tx) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('warehouses'))`;

const assertUniqueName = async (tx: Tx, name: string, excludeId?: string) => {
  const clash = await tx.warehouse.findFirst({
    where: {
      isActive: true,
      name: { equals: name, mode: "insensitive" },
      ...(excludeId && { id: { not: excludeId } }),
    },
    select: { id: true },
  });
  if (clash) throw new AppError(status.CONFLICT, `A warehouse named "${name}" already exists`);
};

const findWarehouseOrThrow = async (id: string, tx: Tx = prisma) => {
  const warehouse = await tx.warehouse.findUnique({ where: { id } });
  if (!warehouse) throw new AppError(status.NOT_FOUND, "Warehouse not found");
  return warehouse;
};

// A warehouse can be deactivated only when it is not the default and holds no stock
const assertCanDeactivate = async (tx: Tx, warehouse: { id: string; name: string; isDefault: boolean }) => {
  if (warehouse.isDefault) {
    throw new AppError(
      status.BAD_REQUEST,
      `"${warehouse.name}" is the default warehouse. Make another warehouse the default first.`,
    );
  }
  const held = await tx.productWarehouse.aggregate({
    where: { warehouseId: warehouse.id, qty: { not: 0 } },
    _count: true,
  });
  if (held._count > 0) {
    throw new AppError(
      status.BAD_REQUEST,
      `"${warehouse.name}" still holds stock of ${held._count} item(s). Transfer or adjust it to zero first.`,
    );
  }
};

const getLowStockThreshold = async () => {
  const settings = await prisma.siteSetting.findUnique({
    where: { id: "default" },
    select: { lowStockThreshold: true },
  });
  return settings?.lowStockThreshold ?? DEFAULT_LOW_STOCK_THRESHOLD;
};

// ── Stock summary (warehouse stock report cards) ─────────────────────

// items = rows with stock, value at cost / price = SUM(qty x price).
// warehouseId undefined = every warehouse.
const getStockSummary = async (warehouseId?: string) => {
  const [row] = await prisma.$queryRaw<
    { items: number; totalQty: number; costValue: number; priceValue: number }[]
  >`
    SELECT
      COUNT(*) FILTER (WHERE pw."qty" > 0)::int AS "items",
      COALESCE(SUM(pw."qty"), 0)::int AS "totalQty",
      COALESCE(SUM(pw."qty" * COALESCE(v."purchasePrice", p."purchasePrice")), 0)::float AS "costValue",
      COALESCE(SUM(pw."qty" * COALESCE(v."sellPrice", p."sellPrice")), 0)::float AS "priceValue"
    FROM "product_warehouses" pw
    JOIN "products" p ON p."id" = pw."productId"
    LEFT JOIN "product_variants" v ON v."id" = pw."variantId"
    WHERE pw."qty" <> 0
    ${warehouseId ? Prisma.sql`AND pw."warehouseId" = ${warehouseId}` : Prisma.empty}
  `;
  return row;
};

// ── Create ───────────────────────────────────────────────────────────

const createWarehouse = async (payload: TCreateWarehousePayload) => {
  return prisma.$transaction(async (tx) => {
    await lockWarehouses(tx);
    await assertUniqueName(tx, payload.name);

    // The first active warehouse always becomes the default
    const hasDefault = await tx.warehouse.count({ where: { isDefault: true, isActive: true } });
    const isDefault = payload.isDefault || hasDefault === 0;
    if (isDefault) {
      await tx.warehouse.updateMany({ where: { isDefault: true }, data: { isDefault: false } });
    }

    return tx.warehouse.create({ data: { ...payload, isDefault } });
  });
};

// ── Read ─────────────────────────────────────────────────────────────

const activeWhere = (isActive?: string): Prisma.WarehouseWhereInput =>
  isActive === "all" ? {} : { isActive: isActive !== "false" };

// Each warehouse with its item count and total pieces
const withStockTotals = async <T extends { id: string }>(warehouses: T[]) => {
  const totals = await prisma.productWarehouse.groupBy({
    by: ["warehouseId"],
    where: { warehouseId: { in: warehouses.map((w) => w.id) }, qty: { gt: 0 } },
    _sum: { qty: true },
    _count: true,
  });
  const byId = new Map(totals.map((t) => [t.warehouseId, t]));
  return warehouses.map((w) => ({
    ...w,
    itemCount: byId.get(w.id)?._count ?? 0,
    totalQty: byId.get(w.id)?._sum.qty ?? 0,
  }));
};

const getWarehouses = async (queryParams: IQueryParams) => {
  const { isActive, ...params } = queryParams;
  const result = await new QueryBuilder(prisma.warehouse, params, {
    searchableFields: ["name", "address", "phone", "email"],
  })
    .search()
    .where(activeWhere(isActive))
    .sort()
    .paginate()
    .execute();

  return { ...result, data: await withStockTotals(result.data as { id: string }[]) };
};

// Active warehouses for dropdowns, default first
const getWarehouseOptions = async () =>
  prisma.warehouse.findMany({
    where: { isActive: true },
    select: { id: true, name: true, isDefault: true },
    orderBy: [{ isDefault: "desc" }, { name: "asc" }],
  });

const getWarehouseById = async (id: string) => {
  const warehouse = await findWarehouseOrThrow(id);
  return { ...warehouse, summary: await getStockSummary(id) };
};

// Stock rows of one warehouse; ?lowOnly=true keeps rows at or under the threshold
const getWarehouseStock = async (id: string, queryParams: IQueryParams) => {
  await findWarehouseOrThrow(id);
  const threshold = await getLowStockThreshold();
  const { lowOnly, searchTerm, ...params } = queryParams;

  const term = searchTerm?.trim();
  const where: Prisma.ProductWarehouseWhereInput = {
    warehouseId: id,
    product: { status: { not: ProductStatus.DELETED } },
    ...(lowOnly === "true" ? { qty: { lte: threshold } } : { qty: { not: 0 } }),
    ...(term && {
      OR: [
        { product: { name: { contains: term, mode: "insensitive" } } },
        { product: { sku: { contains: term, mode: "insensitive" } } },
        { variant: { sku: { contains: term, mode: "insensitive" } } },
        { variant: { combination: { contains: term, mode: "insensitive" } } },
      ],
    }),
  };

  const result = await new QueryBuilder(prisma.productWarehouse, { sortBy: "qty", sortOrder: "asc", ...params })
    .where(where as any)
    .include({
      product: { select: { id: true, name: true, sku: true, images: true, purchasePrice: true, sellPrice: true } },
      variant: { select: { id: true, combination: true, sku: true, purchasePrice: true, sellPrice: true } },
    })
    .sort()
    .paginate()
    .execute();

  return {
    ...result,
    data: (result.data as any[]).map((row) => {
      const cost = row.variant?.purchasePrice ?? row.product.purchasePrice;
      const price = row.variant?.sellPrice ?? row.product.sellPrice;
      return {
        id: row.id,
        productId: row.productId,
        variantId: row.variantId,
        name: row.product.name,
        image: row.product.images?.[0] ?? null,
        combination: row.variant?.combination ?? null,
        code: row.variant?.sku ?? row.product.sku ?? null,
        qty: row.qty,
        cost,
        price,
        costValue: cost * row.qty,
        priceValue: price * row.qty,
        isLow: row.qty <= threshold,
      };
    }),
    threshold,
  };
};

// "Stock by warehouse" for one product: every active warehouse, zero included
const getProductStock = async (productId: string) => {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: { id: true, type: true, variants: { select: { id: true, combination: true } } },
  });
  if (!product) throw new AppError(status.NOT_FOUND, "Product not found");

  const [warehouses, rows] = await Promise.all([
    prisma.warehouse.findMany({
      where: { isActive: true },
      select: { id: true, name: true, isDefault: true },
      orderBy: [{ isDefault: "desc" }, { name: "asc" }],
    }),
    prisma.productWarehouse.findMany({ where: { productId } }),
  ]);
  const qtyOf = (warehouseId: string, variantId: string | null) =>
    rows.find((r) => r.warehouseId === warehouseId && r.variantKey === variantKeyOf(variantId))?.qty ?? 0;

  const lines =
    product.type === "VARIABLE"
      ? product.variants.map((v) => ({ variantId: v.id, combination: v.combination as string | null }))
      : [{ variantId: null, combination: null }];

  return {
    warehouses,
    lines: lines.map((line) => ({
      ...line,
      stocks: warehouses.map((w) => ({ warehouseId: w.id, qty: qtyOf(w.id, line.variantId) })),
      total: warehouses.reduce((sum, w) => sum + qtyOf(w.id, line.variantId), 0),
    })),
  };
};

// Product picker for transfer / adjustment forms: products and variants
// matching the search, with their stock in this warehouse
const searchWarehouseItems = async (id: string, q?: string, inStockOnly?: boolean) => {
  await findWarehouseOrThrow(id);
  const term = q?.trim();

  const products = await prisma.product.findMany({
    where: {
      status: { not: ProductStatus.DELETED },
      ...(term && {
        OR: [
          { name: { contains: term, mode: "insensitive" } },
          { sku: { contains: term, mode: "insensitive" } },
          { variants: { some: { sku: { contains: term, mode: "insensitive" } } } },
        ],
      }),
      ...(inStockOnly && { warehouseStocks: { some: { warehouseId: id, qty: { gt: 0 } } } }),
    },
    select: {
      id: true,
      name: true,
      sku: true,
      type: true,
      images: true,
      purchasePrice: true,
      variants: { select: { id: true, combination: true, sku: true, purchasePrice: true } },
      warehouseStocks: { where: { warehouseId: id }, select: { variantKey: true, qty: true } },
    },
    orderBy: { name: "asc" },
    take: 20,
  });

  const items = products.flatMap((p) => {
    const qtyOf = (variantId: string | null) =>
      p.warehouseStocks.find((s) => s.variantKey === variantKeyOf(variantId))?.qty ?? 0;
    const base = { productId: p.id, name: p.name, image: p.images[0] ?? null };
    return p.type === "VARIABLE"
      ? p.variants.map((v) => ({
          ...base,
          variantId: v.id as string | null,
          combination: v.combination as string | null,
          code: v.sku ?? null,
          cost: v.purchasePrice,
          qty: qtyOf(v.id),
        }))
      : [{ ...base, variantId: null, combination: null, code: p.sku, cost: p.purchasePrice, qty: qtyOf(null) }];
  });

  return inStockOnly ? items.filter((i) => i.qty > 0) : items;
};

// Stock card: movements of one product (optionally one variant / warehouse)
// with a running balance. Movements before `from` form the opening balance.
const getStockMovements = async (queryParams: IQueryParams) => {
  const { productId, variantId, warehouseId, from, to } = queryParams;
  if (!productId) throw new AppError(status.BAD_REQUEST, "Choose a product");

  const fromDate = from ? new Date(`${from}T00:00:00+06:00`) : undefined;
  const toDate = to ? new Date(`${to}T23:59:59.999+06:00`) : undefined;
  if ((fromDate && isNaN(fromDate.getTime())) || (toDate && isNaN(toDate.getTime()))) {
    throw new AppError(status.BAD_REQUEST, "Invalid date range");
  }

  const base: Prisma.StockMovementWhereInput = {
    productId,
    ...(variantId && { variantId }),
    ...(warehouseId && { warehouseId }),
  };

  const [opening, movements] = await Promise.all([
    fromDate
      ? prisma.stockMovement.aggregate({ where: { ...base, date: { lt: fromDate } }, _sum: { qty: true } })
      : null,
    prisma.stockMovement.findMany({
      where: { ...base, date: { ...(fromDate && { gte: fromDate }), ...(toDate && { lte: toDate }) } },
      include: { warehouse: { select: { name: true } } },
      orderBy: [{ date: "asc" }, { createdAt: "asc" }],
      take: MAX_MOVEMENT_ROWS + 1,
    }),
  ]);

  const truncated = movements.length > MAX_MOVEMENT_ROWS;
  const rows = movements.slice(0, MAX_MOVEMENT_ROWS);

  // Human-readable document references for the rows
  const ids = (type: string[]) => [
    ...new Set(rows.filter((m) => type.includes(m.sourceType)).map((m) => m.sourceId)),
  ];
  const [orders, transfers, adjustments] = await Promise.all([
    prisma.order.findMany({
      where: { id: { in: ids(["order", "order-cancel", "order-edit", "order-return"]) } },
      select: { id: true, orderNumber: true },
    }),
    prisma.transfer.findMany({ where: { id: { in: ids(["transfer"]) } }, select: { id: true, referenceNo: true } }),
    prisma.adjustment.findMany({ where: { id: { in: ids(["adjustment"]) } }, select: { id: true, referenceNo: true } }),
  ]);
  const refs = new Map<string, string | null>([
    ...orders.map((o) => [o.id, o.orderNumber] as [string, string | null]),
    ...transfers.map((t) => [t.id, t.referenceNo] as [string, string]),
    ...adjustments.map((a) => [a.id, a.referenceNo] as [string, string]),
  ]);

  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: { id: true, name: true, sku: true, variants: { select: { id: true, combination: true } } },
  });
  if (!product) throw new AppError(status.NOT_FOUND, "Product not found");
  const combinationOf = new Map(product.variants.map((v) => [v.id, v.combination]));

  const openingQty = opening?._sum.qty ?? 0;
  let balance = openingQty;
  return {
    product: {
      id: product.id,
      name: product.name,
      sku: product.sku,
      variant: variantId ? (combinationOf.get(variantId) ?? null) : null,
    },
    opening: openingQty,
    rows: rows.map((m) => {
      balance += m.qty;
      return {
        id: m.id,
        date: m.date,
        type: m.type,
        warehouse: m.warehouse.name,
        variantId: m.variantId,
        // A deleted variant's history keeps its rows without a name
        combination: m.variantId ? (combinationOf.get(m.variantId) ?? "(deleted variant)") : null,
        qty: m.qty,
        sourceType: m.sourceType,
        sourceId: m.sourceId,
        reference: refs.get(m.sourceId) ?? null,
        note: m.note,
        balance,
      };
    }),
    closing: balance,
    truncated,
  };
};

// ── Update ───────────────────────────────────────────────────────────

const updateWarehouse = async (id: string, payload: TUpdateWarehousePayload) => {
  return prisma.$transaction(async (tx) => {
    await lockWarehouses(tx);
    const existing = await findWarehouseOrThrow(id, tx);

    const willBeActive = payload.isActive ?? existing.isActive;
    if (willBeActive) await assertUniqueName(tx, payload.name ?? existing.name, id);

    if (existing.isActive && payload.isActive === false) {
      await assertCanDeactivate(tx, existing);
    }
    if (existing.isDefault && payload.isDefault === false) {
      throw new AppError(
        status.BAD_REQUEST,
        "There must always be a default warehouse. Make another warehouse the default instead.",
      );
    }
    if (payload.isDefault && !willBeActive) {
      throw new AppError(status.BAD_REQUEST, "An inactive warehouse can't be the default");
    }
    if (payload.isDefault && !existing.isDefault) {
      await tx.warehouse.updateMany({ where: { isDefault: true }, data: { isDefault: false } });
    }

    return tx.warehouse.update({ where: { id }, data: payload });
  });
};

// ── Delete (soft) ────────────────────────────────────────────────────

const deleteWarehouse = async (id: string) => {
  return prisma.$transaction(async (tx) => {
    await lockWarehouses(tx);
    const warehouse = await findWarehouseOrThrow(id, tx);
    if (!warehouse.isActive) return warehouse;
    await assertCanDeactivate(tx, warehouse);
    return tx.warehouse.update({ where: { id }, data: { isActive: false } });
  });
};

// Deactivates what it can; the rest come back with the reason
const bulkDeleteWarehouses = async (ids: string[]) => {
  let deactivated = 0;
  const skipped: { id: string; name: string; reason: string }[] = [];

  for (const id of ids) {
    try {
      await deleteWarehouse(id);
      deactivated++;
    } catch (error: any) {
      if (!(error instanceof AppError)) throw error;
      const name = (await prisma.warehouse.findUnique({ where: { id }, select: { name: true } }))?.name;
      skipped.push({ id, name: name ?? id, reason: error.message });
    }
  }
  return { deactivated, skipped };
};

// ── CSV import ───────────────────────────────────────────────────────

// Header: name, phone, email, address. Upserts by name and activates.
const importWarehouses = async (file: Express.Multer.File | undefined) => {
  if (!file) throw new AppError(status.BAD_REQUEST, "CSV file is required");

  const [header, ...rows] = parseCsv(file.buffer.toString("utf8"));
  if (!header) throw new AppError(status.BAD_REQUEST, "The CSV file is empty");
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new AppError(status.BAD_REQUEST, `Import at most ${MAX_IMPORT_ROWS} rows at a time`);
  }

  const keys = header.map(normaliseCsvHeader);
  for (const required of ["name", "address"]) {
    if (!keys.includes(required)) {
      throw new AppError(status.BAD_REQUEST, `Missing column "${required}" in the CSV header`);
    }
  }

  const results: { row: number; name?: string; status: "created" | "updated" | "error"; message?: string }[] = [];

  await prisma.$transaction(
    async (tx) => {
      await lockWarehouses(tx);
      let hasDefault = (await tx.warehouse.count({ where: { isDefault: true, isActive: true } })) > 0;

      for (const [index, cells] of rows.entries()) {
        const line = index + 2;
        const record = Object.fromEntries(keys.map((key, i) => [key, cells[i] ?? ""]));
        const parsed = importWarehouseRowZodSchema.safeParse(record);
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          results.push({
            row: line,
            name: record.name || undefined,
            status: "error",
            message: `${issue.path.join(".")}: ${issue.message}`,
          });
          continue;
        }

        const data = { ...parsed.data, isActive: true };
        const existing = await tx.warehouse.findFirst({
          where: { name: { equals: data.name, mode: "insensitive" } },
          orderBy: [{ isActive: "desc" }, { updatedAt: "desc" }],
          select: { id: true },
        });

        if (existing) {
          await tx.warehouse.update({ where: { id: existing.id }, data });
          results.push({ row: line, name: data.name, status: "updated" });
        } else {
          await tx.warehouse.create({ data: { ...data, isDefault: !hasDefault } });
          hasDefault = true;
          results.push({ row: line, name: data.name, status: "created" });
        }
      }
    },
    { timeout: 60_000, maxWait: 10_000 },
  );

  return {
    total: results.length,
    created: results.filter((r) => r.status === "created").length,
    updated: results.filter((r) => r.status === "updated").length,
    failed: results.filter((r) => r.status === "error").length,
    results,
  };
};

export const WarehouseService = {
  createWarehouse,
  getWarehouses,
  getWarehouseOptions,
  getWarehouseById,
  getWarehouseStock,
  getStockSummary,
  getProductStock,
  searchWarehouseItems,
  getStockMovements,
  updateWarehouse,
  deleteWarehouse,
  bulkDeleteWarehouses,
  importWarehouses,
};
