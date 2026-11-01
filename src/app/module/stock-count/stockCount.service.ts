import status from "http-status";
import { Prisma } from "../../../generated/prisma/client";
import { ProductStatus, StockCountType } from "../../../generated/prisma/enums";
import { prisma } from "../../lib/prisma";
import { assertActiveWarehouses, nextReference, variantKeyOf } from "../../lib/inventory";
import AppError from "../../errorHelpers/AppError";
import { IQueryParams } from "../../interfaces/query.interface";
import { QueryBuilder } from "../../utils/QueryBuilder";
import { normaliseCsvHeader, parseCsv } from "../../utils/csv";

// One line of the snapshot taken when the count is created
export interface StockCountItem {
  productId: string;
  variantId: string | null;
  name: string;
  variant: string | null;
  code: string | null;
  expected: number;
}

const CSV_HEADER = ["Product Name", "Variant", "Product Code", "Expected", "Counted", "Item ID"];

// Item ID lets the upload match rows even if names or codes were edited
const itemIdOf = (item: { productId: string; variantId: string | null }) =>
  `${item.productId}:${variantKeyOf(item.variantId)}`;

const csvCell = (value: unknown) => {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const findCountOrThrow = async (id: string) => {
  const count = await prisma.stockCount.findUnique({
    where: { id },
    include: { warehouse: { select: { id: true, name: true } } },
  });
  if (!count) throw new AppError(status.NOT_FOUND, "Stock count not found");
  return count;
};

// ── Create ───────────────────────────────────────────────────────────

// Snapshot of the warehouse's stock rows (all, or the chosen categories /
// brands) as the expected quantities
const createStockCount = async (
  payload: {
    warehouseId: string;
    type: StockCountType;
    categoryIds?: string[];
    brandIds?: string[];
    note?: string | null;
  },
  userId: string,
) => {
  const categoryIds = payload.type === StockCountType.PARTIAL ? (payload.categoryIds ?? []) : [];
  const brandIds = payload.type === StockCountType.PARTIAL ? (payload.brandIds ?? []) : [];
  if (payload.type === StockCountType.PARTIAL && categoryIds.length === 0 && brandIds.length === 0) {
    throw new AppError(status.BAD_REQUEST, "A partial count needs at least one category or brand");
  }

  return prisma.$transaction(async (tx) => {
    await assertActiveWarehouses(tx, [payload.warehouseId]);

    const rows = await tx.productWarehouse.findMany({
      where: {
        warehouseId: payload.warehouseId,
        qty: { not: 0 },
        product: {
          status: { not: ProductStatus.DELETED },
          ...(categoryIds.length > 0 && { categoryId: { in: categoryIds } }),
          ...(brandIds.length > 0 && { brandId: { in: brandIds } }),
        },
      },
      include: {
        product: { select: { name: true, sku: true } },
        variant: { select: { combination: true, sku: true } },
      },
    });
    if (rows.length === 0) {
      throw new AppError(status.BAD_REQUEST, "No products with stock match this count in the chosen warehouse");
    }

    const items: StockCountItem[] = rows
      .map((row) => ({
        productId: row.productId,
        variantId: row.variantId,
        name: row.product.name,
        variant: row.variant?.combination ?? null,
        code: row.variant?.sku ?? row.product.sku ?? null,
        expected: row.qty,
      }))
      .sort((a, b) => a.name.localeCompare(b.name) || (a.variant ?? "").localeCompare(b.variant ?? ""));

    return tx.stockCount.create({
      data: {
        referenceNo: await nextReference(tx, "scr"),
        warehouseId: payload.warehouseId,
        type: payload.type,
        categoryIds,
        brandIds,
        items: items as unknown as Prisma.InputJsonValue,
        note: payload.note ?? null,
        createdById: userId,
      },
    });
  });
};

// ── CSV ──────────────────────────────────────────────────────────────

// The sheet staff fill in: Counted left empty
const getCountSheet = async (id: string) => {
  const count = await findCountOrThrow(id);
  const items = count.items as unknown as StockCountItem[];
  const lines = [
    CSV_HEADER.join(","),
    ...items.map((item) =>
      [item.name, item.variant, item.code, item.expected, "", itemIdOf(item)].map(csvCell).join(","),
    ),
  ];
  return { filename: `${count.referenceNo}.csv`, csv: `${lines.join("\r\n")}\r\n` };
};

// Reads the uploaded sheet against the snapshot. An empty Counted cell means
// 0; snapshot items missing from the file are left out (not counted).
const readCountedSheet = (items: StockCountItem[], csvText: string) => {
  const [header, ...rows] = parseCsv(csvText);
  if (!header) throw new AppError(status.BAD_REQUEST, "The CSV file is empty");

  const keys = header.map(normaliseCsvHeader);
  const col = (name: string) => keys.indexOf(name);
  if (col("counted") === -1) {
    throw new AppError(status.BAD_REQUEST, 'The CSV needs a "Counted" column. Use the sheet downloaded for this count.');
  }

  const byItemId = new Map(items.map((i) => [itemIdOf(i), i]));
  const byCode = new Map(items.filter((i) => i.code).map((i) => [i.code!.toLowerCase(), i]));
  const byName = new Map(items.map((i) => [`${i.name}|${i.variant ?? ""}`.toLowerCase(), i]));

  const counted = new Map<StockCountItem, number>();
  const unmatched: number[] = [];
  const cell = (cells: string[], name: string) => (col(name) >= 0 ? (cells[col(name)] ?? "").trim() : "");

  rows.forEach((cells, index) => {
    const line = index + 2;
    const item =
      byItemId.get(cell(cells, "itemid")) ??
      byCode.get(cell(cells, "productcode").toLowerCase()) ??
      byName.get(`${cell(cells, "productname")}|${cell(cells, "variant")}`.toLowerCase());
    if (!item) {
      unmatched.push(line);
      return;
    }

    const raw = cell(cells, "counted");
    const value = raw === "" ? 0 : Number(raw);
    if (!Number.isInteger(value) || value < 0) {
      throw new AppError(status.BAD_REQUEST, `Row ${line}: Counted must be a whole number of 0 or more`);
    }
    counted.set(item, value);
  });

  return { counted, unmatched };
};

// Rows whose counted quantity differs from the expected one
const buildDifferences = async (items: StockCountItem[], csvText: string) => {
  const { counted, unmatched } = readCountedSheet(items, csvText);

  const changed = [...counted].filter(([item, qty]) => qty !== item.expected);
  const [products, variants] = await Promise.all([
    prisma.product.findMany({
      where: { id: { in: changed.map(([i]) => i.productId) } },
      select: { id: true, purchasePrice: true },
    }),
    prisma.productVariant.findMany({
      where: { id: { in: changed.map(([i]) => i.variantId).filter((v): v is string => !!v) } },
      select: { id: true, purchasePrice: true },
    }),
  ]);
  const costOf = (item: StockCountItem) =>
    (item.variantId ? variants.find((v) => v.id === item.variantId)?.purchasePrice : undefined) ??
    products.find((p) => p.id === item.productId)?.purchasePrice ??
    0;

  const rows = changed.map(([item, qty]) => {
    const difference = qty - item.expected;
    const unitCost = costOf(item);
    return { ...item, counted: qty, difference, unitCost, costImpact: unitCost * difference };
  });

  return {
    rows,
    countedItems: counted.size,
    totalItems: items.length,
    unmatchedRows: unmatched,
    totalCostImpact: rows.reduce((sum, r) => sum + r.costImpact, 0),
  };
};

// Upload the filled-in sheet. Can be re-uploaded until the count is adjusted.
const finalizeStockCount = async (id: string, file: Express.Multer.File | undefined) => {
  if (!file) throw new AppError(status.BAD_REQUEST, "Upload the counted CSV file");
  const count = await findCountOrThrow(id);
  if (count.isAdjusted) {
    throw new AppError(status.BAD_REQUEST, "This stock count has already been adjusted");
  }

  const csvText = file.buffer.toString("utf8");
  const differences = await buildDifferences(count.items as unknown as StockCountItem[], csvText);
  if (differences.countedItems === 0) {
    throw new AppError(status.BAD_REQUEST, "No rows in the file match this stock count");
  }

  await prisma.stockCount.update({
    where: { id },
    data: {
      finalCsv: csvText,
      finalizedAt: new Date(),
      // Nothing to fix: the count is settled
      isAdjusted: differences.rows.length === 0,
    },
  });
  return differences;
};

const getDifferences = async (id: string) => {
  const count = await findCountOrThrow(id);
  if (!count.finalCsv) throw new AppError(status.BAD_REQUEST, "Upload the counted sheet first");
  return {
    stockCount: { id: count.id, referenceNo: count.referenceNo, warehouse: count.warehouse, isAdjusted: count.isAdjusted },
    ...(await buildDifferences(count.items as unknown as StockCountItem[], count.finalCsv)),
  };
};

// ── Read / delete ────────────────────────────────────────────────────

const getStockCounts = async (queryParams: IQueryParams) => {
  const { warehouseId, ...params } = queryParams;
  const result = await new QueryBuilder(prisma.stockCount, params, { searchableFields: ["referenceNo", "note"] })
    .search()
    .where({ ...(warehouseId && { warehouseId }) })
    .include({
      warehouse: { select: { id: true, name: true } },
      createdBy: { select: { id: true, name: true } },
      adjustments: { select: { id: true, referenceNo: true } },
    })
    .omit({ items: true, finalCsv: true })
    .sort()
    .paginate()
    .execute();

  return result;
};

const getStockCountById = async (id: string) => {
  const count = await prisma.stockCount.findUnique({
    where: { id },
    include: {
      warehouse: { select: { id: true, name: true } },
      createdBy: { select: { id: true, name: true } },
      adjustments: { select: { id: true, referenceNo: true } },
    },
    omit: { finalCsv: true },
  });
  if (!count) throw new AppError(status.NOT_FOUND, "Stock count not found");
  const [categories, brands] = await Promise.all([
    prisma.category.findMany({ where: { id: { in: count.categoryIds } }, select: { id: true, name: true } }),
    prisma.brand.findMany({ where: { id: { in: count.brandIds } }, select: { id: true, name: true } }),
  ]);
  return { ...count, categories, brands };
};

const deleteStockCount = async (id: string) => {
  const count = await prisma.stockCount.findUnique({
    where: { id },
    include: { _count: { select: { adjustments: true } } },
  });
  if (!count) throw new AppError(status.NOT_FOUND, "Stock count not found");
  if (count._count.adjustments > 0) {
    throw new AppError(status.BAD_REQUEST, "Delete the adjustment made from this count first");
  }
  await prisma.stockCount.delete({ where: { id } });
  return { id };
};

export const StockCountService = {
  createStockCount,
  getCountSheet,
  finalizeStockCount,
  getDifferences,
  getStockCounts,
  getStockCountById,
  deleteStockCount,
};
