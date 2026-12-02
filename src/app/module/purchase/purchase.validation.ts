import z from "zod";
import { PaymentMethod, PurchaseStatus, VatType } from "../../../generated/prisma/enums";
import { zBusinessDate, zMoney, zOptionalText, zPositiveMoney, zRate } from "../../lib/erpZod";

const zQty = z.coerce.number().int("Quantity must be a whole number").max(1_000_000);

export const purchaseItemZodSchema = z.object({
  productId: z.string().uuid("Invalid product"),
  variantId: z.string().uuid("Invalid variant").nullable().optional(),
  qty: zQty.positive("Quantity must be above 0"),
  // Only used when the status is PARTIAL
  received: zQty.nonnegative("Received cannot be negative").optional(),
  unitCost: zMoney,
  discount: zMoney.default(0),
  taxRate: zRate.default(0),
  // Defaults to the product's VAT type
  taxMethod: z.enum(VatType).optional().nullable(),
  expireDate: zBusinessDate.optional().nullable(),
});

export const purchaseZodSchema = z.object({
  date: zBusinessDate,
  supplierId: z.string().uuid("Invalid supplier").optional().nullable(),
  warehouseId: z.string().uuid("Choose a warehouse"),
  status: z.enum(PurchaseStatus),
  orderTaxRate: zRate.default(0),
  orderDiscount: zMoney.default(0),
  shippingCost: zMoney.default(0),
  note: zOptionalText(1000),
  items: z.array(purchaseItemZodSchema).min(1, "Add at least one product").max(300),
});

export const purchasePaymentZodSchema = z.object({
  date: zBusinessDate,
  amount: zPositiveMoney,
  // Cash handed over; change = payingAmount - amount
  payingAmount: zMoney.optional(),
  // The default account is used when empty
  accountId: z.string().uuid("Invalid account").optional().nullable(),
  method: z.enum(PaymentMethod).default(PaymentMethod.CASH),
  chequeNo: zOptionalText(60),
  note: zOptionalText(500),
});

export type TPurchasePayload = z.infer<typeof purchaseZodSchema>;
export type TPurchasePaymentPayload = z.infer<typeof purchasePaymentZodSchema>;
