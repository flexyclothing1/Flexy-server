import z from "zod";
import { TransferStatus } from "../../../generated/prisma/enums";

const money = z.coerce.number({ message: "Must be a number" }).nonnegative("Cannot be negative").max(999_999_999);

export const transferItemZodSchema = z.object({
  productId: z.string().uuid("Invalid product"),
  variantId: z.string().uuid("Invalid variant").nullable().optional(),
  qty: z.number().int("Quantity must be a whole number").positive("Quantity must be above 0").max(1_000_000),
  unitCost: money,
  taxRate: z.coerce.number().min(0).max(100, "Tax rate is a percentage (0-100)").default(0),
});

// Create and edit send the whole document; edit replaces every line
export const transferZodSchema = z
  .object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD"),
    status: z.enum(TransferStatus),
    fromWarehouseId: z.string().uuid("Choose the source warehouse"),
    toWarehouseId: z.string().uuid("Choose the destination warehouse"),
    shippingCost: money.default(0),
    note: z
      .string()
      .trim()
      .max(1000)
      .optional()
      .nullable()
      .transform((v) => (v ? v : null)),
    items: z.array(transferItemZodSchema).min(1, "Add at least one product").max(300),
  })
  .refine((v) => v.fromWarehouseId !== v.toWarehouseId, {
    message: "Source and destination must be different warehouses",
    path: ["toWarehouseId"],
  });

export const transferStatusZodSchema = z.object({
  status: z.enum(TransferStatus),
});

export type TTransferPayload = z.infer<typeof transferZodSchema>;
