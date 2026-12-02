// Purchase / purchase-return totals (blueprint 4.2). The client computes the
// same numbers for a live preview, but the server always recomputes them and
// ignores client totals.
//
// per line (unitCost = cost per piece, discount = per-piece discount)
//   EXCLUDED (tax added on top):  net = unitCost - discount
//                                 tax = net x rate% x qty;   total = net x qty + tax
//   INCLUDED (cost includes tax): incl = unitCost - discount; net = incl x 100 / (100 + rate)
//                                 tax = (incl - net) x qty;  total = incl x qty
// document
//   totalQty = SUM(qty); totalDiscount = SUM(discount x qty); totalTax = SUM(tax); totalCost = SUM(total)
//   orderTax = (totalCost - orderDiscount) x orderTaxRate%
//   grandTotal = totalCost + orderTax + shippingCost - orderDiscount
import status from "http-status";
import { Prisma } from "../../generated/prisma/client";
import { VatType } from "../../generated/prisma/enums";
import AppError from "../errorHelpers/AppError";
import { D, round2 } from "./erp";
import { Tx } from "./inventory";

export interface CalcLineInput {
  productId: string;
  variantId?: string | null;
  qty: number;
  unitCost: number;
  discount?: number;
  taxRate?: number;
  taxMethod?: VatType | null;
}

export const calcLine = (line: CalcLineInput & { taxMethod: VatType }) => {
  const qty = line.qty;
  const unitCost = D(line.unitCost);
  const discount = D(line.discount ?? 0);
  const rate = D(line.taxRate ?? 0);
  if (discount.gt(unitCost)) throw new AppError(status.BAD_REQUEST, "A discount cannot be larger than the unit cost");

  const afterDiscount = unitCost.minus(discount);
  let netUnitCost: Prisma.Decimal;
  let tax: Prisma.Decimal;
  let total: Prisma.Decimal;
  if (line.taxMethod === VatType.INCLUDED) {
    netUnitCost = afterDiscount.times(100).dividedBy(rate.plus(100));
    tax = afterDiscount.minus(netUnitCost).times(qty);
    total = afterDiscount.times(qty);
  } else {
    netUnitCost = afterDiscount;
    tax = netUnitCost.times(rate).dividedBy(100).times(qty);
    total = netUnitCost.times(qty).plus(tax);
  }

  return {
    productId: line.productId,
    variantId: line.variantId ?? null,
    qty,
    unitCost: round2(unitCost),
    discount: round2(discount),
    taxMethod: line.taxMethod,
    taxRate: rate.toDecimalPlaces(2),
    netUnitCost: round2(netUnitCost),
    tax: round2(tax),
    total: round2(total),
  };
};

export const calcDocument = (
  lines: ReturnType<typeof calcLine>[],
  header: { orderTaxRate?: number; orderDiscount?: number; shippingCost?: number },
) => {
  const totalCost = lines.reduce((s, l) => s.plus(l.total), D(0));
  const orderDiscount = round2(D(header.orderDiscount ?? 0));
  const orderTaxRate = D(header.orderTaxRate ?? 0).toDecimalPlaces(2);
  const shippingCost = round2(D(header.shippingCost ?? 0));
  if (orderDiscount.gt(totalCost)) {
    throw new AppError(status.BAD_REQUEST, "The order discount cannot be larger than the total cost");
  }
  const orderTax = round2(totalCost.minus(orderDiscount).times(orderTaxRate).dividedBy(100));

  return {
    itemCount: lines.length,
    totalQty: lines.reduce((s, l) => s + l.qty, 0),
    totalDiscount: round2(lines.reduce((s, l) => s.plus(l.discount.times(l.qty)), D(0))),
    totalTax: lines.reduce((s, l) => s.plus(l.tax), D(0)),
    totalCost,
    orderTaxRate,
    orderTax,
    orderDiscount,
    shippingCost,
    grandTotal: totalCost.plus(orderTax).plus(shippingCost).minus(orderDiscount),
  };
};

// Fills each line's tax method from its product (vatType) when not given
export const withTaxMethods = async <T extends CalcLineInput>(tx: Tx, lines: T[]) => {
  const products = await tx.product.findMany({
    where: { id: { in: [...new Set(lines.map((l) => l.productId))] } },
    select: { id: true, vatType: true },
  });
  return lines.map((line) => ({
    ...line,
    taxMethod: line.taxMethod ?? products.find((p) => p.id === line.productId)?.vatType ?? VatType.EXCLUDED,
  }));
};
