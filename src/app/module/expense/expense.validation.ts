import z from "zod";
import { zBusinessDate, zIds, zOptionalText, zPositiveMoney } from "../../lib/erpZod";

const zCode = z.string().trim().regex(/^[A-Za-z0-9-]{1,20}$/, "Code: letters, digits or dashes (max 20)");

export const createExpenseCategoryZodSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(100),
  // Generated (8 random digits) when left empty
  code: zCode.optional(),
});

export const updateExpenseCategoryZodSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(100).optional(),
  code: zCode.optional(),
  isActive: z.boolean().optional(),
});

export const bulkDeleteExpenseCategoryZodSchema = zIds;

// Dates accept "YYYY-MM-DD" (business date) or a full ISO timestamp
const zExpenseDate = z.union([zBusinessDate, z.string().datetime({ offset: true })]);

export const createExpenseZodSchema = z.object({
  categoryId: z.string().uuid("Invalid expense category"),
  name: z.string().trim().min(1, "Name is required").max(150),
  amount: zPositiveMoney,
  note: zOptionalText(500),
  date: zExpenseDate,
  // The default account is used when empty
  accountId: z.string().uuid("Invalid account").optional().nullable(),
  warehouseId: z.string().uuid("Invalid warehouse").optional().nullable(),
});

export const updateExpenseZodSchema = createExpenseZodSchema.partial();

export type TCreateExpensePayload = z.infer<typeof createExpenseZodSchema>;
export type TUpdateExpensePayload = z.infer<typeof updateExpenseZodSchema>;
