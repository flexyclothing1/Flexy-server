import z from "zod";
import { AdjustmentAction } from "../../../generated/prisma/enums";

export const adjustmentZodSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD"),
  warehouseId: z.string().uuid("Choose a warehouse"),
  // Only on create: the stock count this adjustment settles
  stockCountId: z.string().uuid().nullable().optional(),
  note: z
    .string()
    .trim()
    .max(1000)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null)),
  items: z
    .array(
      z.object({
        productId: z.string().uuid("Invalid product"),
        variantId: z.string().uuid("Invalid variant").nullable().optional(),
        qty: z.number().int("Quantity must be a whole number").positive("Quantity must be above 0").max(1_000_000),
        action: z.enum(AdjustmentAction),
      }),
    )
    .min(1, "Add at least one product")
    .max(500),
});

export type TAdjustmentPayload = z.infer<typeof adjustmentZodSchema>;
