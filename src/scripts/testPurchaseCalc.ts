// Checks the purchase formulas (blueprint 4.2) against hand-worked numbers.
// Run: npx tsx src/scripts/testPurchaseCalc.ts
import assert from "node:assert/strict";
import { VatType } from "../generated/prisma/enums";
import { calcDocument, calcLine } from "../app/lib/purchaseCalc";

const eq = (actual: { toString(): string }, expected: string, label: string) =>
  assert.equal(actual.toString(), expected, `${label}: expected ${expected}, got ${actual}`);

// Exclusive: cost 100, discount 10, 15% tax, qty 3
// net = 90; tax = 90 x 15% x 3 = 40.5; total = 270 + 40.5 = 310.5
const exclusive = calcLine({ productId: "a", qty: 3, unitCost: 100, discount: 10, taxRate: 15, taxMethod: VatType.EXCLUDED });
eq(exclusive.netUnitCost, "90", "exclusive net");
eq(exclusive.tax, "40.5", "exclusive tax");
eq(exclusive.total, "310.5", "exclusive total");

// Inclusive: cost 115 incl. 15% tax, no discount, qty 2
// net = 115 x 100 / 115 = 100; tax = (115 - 100) x 2 = 30; total = 230
const inclusive = calcLine({ productId: "b", qty: 2, unitCost: 115, taxRate: 15, taxMethod: VatType.INCLUDED });
eq(inclusive.netUnitCost, "100", "inclusive net");
eq(inclusive.tax, "30", "inclusive tax");
eq(inclusive.total, "230", "inclusive total");

// Document: totalCost = 540.5; orderDiscount 40.5 -> taxable 500; 10% order tax = 50
// grand = 540.5 + 50 + 20 shipping - 40.5 = 570
const doc = calcDocument([exclusive, inclusive], { orderTaxRate: 10, orderDiscount: 40.5, shippingCost: 20 });
eq(doc.totalQty, "5", "total qty");
eq(doc.totalDiscount, "30", "total discount (10 x 3)");
eq(doc.totalTax, "70.5", "total tax");
eq(doc.totalCost, "540.5", "total cost");
eq(doc.orderTax, "50", "order tax");
eq(doc.grandTotal, "570", "grand total");

assert.throws(() => calcLine({ productId: "c", qty: 1, unitCost: 5, discount: 6, taxMethod: VatType.EXCLUDED }));
assert.throws(() => calcDocument([exclusive], { orderDiscount: 1000 }));

console.log("Purchase formulas OK");
