// Verifies the stock ledger against the cached totals. Exits with code 1 on
// any mismatch. Read-only.
//   1. ProductWarehouse.qty      = SUM(StockMovement.qty) per product/variant/warehouse
//   2. ProductVariant.quantity   = SUM(ProductWarehouse.qty) of that variant
//   3. Product.stock             = SUM(ProductWarehouse.qty) of that product
// Run: npx tsx src/scripts/checkStockConsistency.ts
import { prisma } from "../app/lib/prisma";

async function main() {
  const ledgerVsWarehouse = await prisma.$queryRaw<
    { productId: string; variantKey: string; warehouseId: string; cached: number; ledger: number }[]
  >`
    WITH ledger AS (
      SELECT m."productId", COALESCE(m."variantId", '') AS "variantKey", m."warehouseId", SUM(m."qty")::int AS qty
      FROM "stock_movements" m
      -- History of a deleted variant has no warehouse row to compare with
      WHERE m."variantId" IS NULL OR EXISTS (SELECT 1 FROM "product_variants" v WHERE v."id" = m."variantId")
      GROUP BY 1, 2, 3
    )
    SELECT COALESCE(pw."productId", l."productId") AS "productId",
           COALESCE(pw."variantKey", l."variantKey") AS "variantKey",
           COALESCE(pw."warehouseId", l."warehouseId") AS "warehouseId",
           COALESCE(pw."qty", 0) AS cached, COALESCE(l.qty, 0) AS ledger
    FROM "product_warehouses" pw
    FULL OUTER JOIN ledger l
      ON l."productId" = pw."productId" AND l."variantKey" = pw."variantKey" AND l."warehouseId" = pw."warehouseId"
    WHERE COALESCE(pw."qty", 0) <> COALESCE(l.qty, 0)
  `;

  const variantTotals = await prisma.$queryRaw<{ variantId: string; cached: number; warehouses: number }[]>`
    SELECT v."id" AS "variantId", v."quantity" AS cached, COALESCE(SUM(pw."qty"), 0)::int AS warehouses
    FROM "product_variants" v
    JOIN "products" p ON p."id" = v."productId" AND p."type" = 'VARIABLE'
    LEFT JOIN "product_warehouses" pw ON pw."variantId" = v."id"
    GROUP BY v."id"
    HAVING v."quantity" <> COALESCE(SUM(pw."qty"), 0)
  `;

  const productTotals = await prisma.$queryRaw<{ productId: string; name: string; cached: number; warehouses: number }[]>`
    SELECT p."id" AS "productId", p."name", p."stock" AS cached, COALESCE(SUM(pw."qty"), 0)::int AS warehouses
    FROM "products" p
    LEFT JOIN "product_warehouses" pw ON pw."productId" = p."id"
    GROUP BY p."id"
    HAVING p."stock" <> COALESCE(SUM(pw."qty"), 0)
  `;

  const report = [
    ["Warehouse stock vs ledger", ledgerVsWarehouse],
    ["Variant quantity vs warehouses", variantTotals],
    ["Product stock vs warehouses", productTotals],
  ] as const;

  let failed = false;
  for (const [label, rows] of report) {
    if (rows.length === 0) {
      console.log(`OK   ${label}`);
    } else {
      failed = true;
      console.log(`FAIL ${label}: ${rows.length} mismatch(es)`);
      console.table(rows.slice(0, 20));
    }
  }
  if (failed) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
