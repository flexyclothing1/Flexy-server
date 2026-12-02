// Verifies the money ledger and the purchase totals against their cached
// values. Exits with code 1 on any mismatch. Read-only.
//   1. MoneyAccount.balance  = SUM(CREDIT) - SUM(DEBIT) of its AccountTransactions
//   2. Purchase.paidAmount   = SUM(Payment.amount) of the purchase
//   3. every Payment / Expense / Payroll / MoneyTransfer / cash PurchaseReturn
//      has exactly its ledger rows
// Run: npx tsx src/scripts/checkLedgerConsistency.ts
import { prisma } from "../app/lib/prisma";

async function main() {
  const balances = await prisma.$queryRaw<{ id: string; name: string; cached: string; ledger: string }[]>`
    SELECT a."id", a."name", a."balance"::text AS cached,
      COALESCE(SUM(CASE WHEN t."direction" = 'CREDIT' THEN t."amount" ELSE -t."amount" END), 0)::text AS ledger
    FROM "money_accounts" a LEFT JOIN "account_transactions" t ON t."accountId" = a."id"
    GROUP BY a."id"
    HAVING a."balance" <> COALESCE(SUM(CASE WHEN t."direction" = 'CREDIT' THEN t."amount" ELSE -t."amount" END), 0)`;

  const paid = await prisma.$queryRaw<{ referenceNo: string; cached: string; payments: string }[]>`
    SELECT p."referenceNo", p."paidAmount"::text AS cached, COALESCE(SUM(pm."amount"), 0)::text AS payments
    FROM "purchases" p LEFT JOIN "payments" pm ON pm."purchaseId" = p."id"
    GROUP BY p."id"
    HAVING p."paidAmount" <> COALESCE(SUM(pm."amount"), 0)`;

  const missing = await prisma.$queryRaw<{ kind: string; reference: string }[]>`
    SELECT 'purchase payment' AS kind, pm."reference" AS reference FROM "payments" pm
      WHERE pm."purchaseId" IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM "account_transactions" t WHERE t."sourceType" = 'PURCHASE_PAYMENT' AND t."sourceId" = pm."id" AND t."amount" = pm."amount")
    UNION ALL
    SELECT 'sale payment', pm."reference" FROM "payments" pm
      WHERE pm."orderId" IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM "account_transactions" t WHERE t."sourceType" = 'SALE_PAYMENT' AND t."sourceId" = pm."id" AND t."amount" = pm."amount")
    UNION ALL
    SELECT 'expense', e."referenceNo" FROM "expenses" e
      WHERE e."accountId" IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM "account_transactions" t WHERE t."sourceType" = 'EXPENSE' AND t."sourceId" = e."id" AND t."amount" = e."amount")
    UNION ALL
    SELECT 'payroll', p."referenceNo" FROM "payrolls" p
      WHERE NOT EXISTS (
        SELECT 1 FROM "account_transactions" t WHERE t."sourceType" = 'PAYROLL' AND t."sourceId" = p."id" AND t."amount" = p."amount")
    UNION ALL
    SELECT 'money transfer', m."referenceNo" FROM "money_transfers" m
      WHERE (SELECT COUNT(*) FROM "account_transactions" t
             WHERE t."sourceType" IN ('TRANSFER_IN', 'TRANSFER_OUT') AND t."sourceId" = m."id" AND t."amount" = m."amount") <> 2
    UNION ALL
    SELECT 'purchase return refund', r."referenceNo" FROM "purchase_returns" r
      WHERE r."refundMode" = 'CASH' AND r."grandTotal" > 0 AND NOT EXISTS (
        SELECT 1 FROM "account_transactions" t WHERE t."sourceType" = 'PURCHASE_RETURN' AND t."sourceId" = r."id" AND t."amount" = r."grandTotal")
    UNION ALL
    SELECT 'orphan ledger row', t."sourceType" || ' ' || t."sourceId" FROM "account_transactions" t
      WHERE (t."sourceType" = 'EXPENSE' AND NOT EXISTS (SELECT 1 FROM "expenses" e WHERE e."id" = t."sourceId"))
         OR (t."sourceType" = 'PAYROLL' AND NOT EXISTS (SELECT 1 FROM "payrolls" p WHERE p."id" = t."sourceId"))
         OR (t."sourceType" IN ('PURCHASE_PAYMENT', 'SALE_PAYMENT') AND NOT EXISTS (SELECT 1 FROM "payments" pm WHERE pm."id" = t."sourceId"))`;

  const problems = balances.length + paid.length + missing.length;
  for (const b of balances) console.log(`Account "${b.name}": balance ${b.cached}, ledger ${b.ledger}`);
  for (const p of paid) console.log(`Purchase ${p.referenceNo}: paidAmount ${p.cached}, payments ${p.payments}`);
  for (const m of missing) console.log(`Missing / wrong ledger row: ${m.kind} ${m.reference}`);

  console.log(problems === 0 ? "Money ledger is consistent." : `${problems} problem(s) found.`);
  await prisma.$disconnect();
  process.exit(problems === 0 ? 0 : 1);
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect();
  process.exit(1);
});
