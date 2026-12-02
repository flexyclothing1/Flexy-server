// Zod building blocks shared by the ERP modules
import z from "zod";

export const zMoney = z.coerce
  .number({ message: "Must be a number" })
  .nonnegative("Cannot be negative")
  .max(999_999_999, "Amount is too large");

export const zPositiveMoney = z.coerce
  .number({ message: "Must be a number" })
  .positive("Must be above 0")
  .max(999_999_999, "Amount is too large");

export const zRate = z.coerce.number().min(0).max(100, "Rate is a percentage (0-100)");

export const zBusinessDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD");

export const zMonth = z.string().regex(/^\d{4}-\d{2}$/, "Month must be YYYY-MM");

export const zTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Time must be HH:MM (24-hour)");

export const zOptionalText = (max = 1000) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));

export const zId = (message = "Invalid id") => z.string().uuid(message);

export const zIds = z.object({ ids: z.array(z.string().uuid()).min(1, "Select at least one row").max(500) });
