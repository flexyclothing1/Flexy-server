import z from "zod";
import { PaymentMethod } from "../../../generated/prisma/enums";
import { zMoney, zOptionalText } from "../../lib/erpZod";

export const createAccountZodSchema = z.object({
  accountNo: z.string().trim().min(1, "Account number is required").max(60),
  name: z.string().trim().min(1, "Name is required").max(100),
  initialBalance: zMoney.default(0),
  note: zOptionalText(500),
});

export const updateAccountZodSchema = z.object({
  accountNo: z.string().trim().min(1).max(60).optional(),
  name: z.string().trim().min(1).max(100).optional(),
  initialBalance: zMoney.optional(),
  note: zOptionalText(500),
  isActive: z.boolean().optional(),
});

export const erpSettingZodSchema = z.object({
  staffAccess: z.enum(["ALL", "OWN"]).optional(),
  hrmCheckIn: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  hrmCheckOut: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  // Order payment method key -> account id (null removes the mapping)
  paymentAccounts: z.record(z.string().max(40), z.string().uuid().nullable()).optional(),
});

export const paymentMethodValues = Object.values(PaymentMethod);

export type TCreateAccountPayload = z.infer<typeof createAccountZodSchema>;
export type TUpdateAccountPayload = z.infer<typeof updateAccountZodSchema>;
export type TErpSettingPayload = z.infer<typeof erpSettingZodSchema>;
