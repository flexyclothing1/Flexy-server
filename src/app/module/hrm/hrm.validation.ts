import z from "zod";
import { AttendanceStatus, PaymentMethod } from "../../../generated/prisma/enums";
import { zBusinessDate, zMoney, zMonth, zOptionalText, zPositiveMoney, zTime } from "../../lib/erpZod";

export const departmentZodSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(100),
  isActive: z.boolean().optional(),
});

const employeeFields = {
  name: z.string().trim().min(1, "Name is required").max(100),
  email: z.string().trim().toLowerCase().email("Invalid email"),
  phone: z.string().trim().min(5, "Phone is required").max(30),
  departmentId: z.string().uuid("Choose a department"),
  address: zOptionalText(300),
  city: zOptionalText(100),
  country: zOptionalText(100),
  designation: zOptionalText(100),
  joiningDate: zBusinessDate.optional().nullable(),
  basicSalary: zMoney.optional().nullable(),
};

export const createEmployeeZodSchema = z
  .object({
    ...employeeFields,
    // "Add as user": also create a dashboard login with this staff role
    addAsUser: z.boolean().default(false),
    password: z.string().min(8, "Password must be at least 8 characters").max(100).optional(),
    staffRoleId: z.string().uuid("Choose a role").optional(),
  })
  .refine((v) => !v.addAsUser || (v.password && v.staffRoleId), {
    message: "A password and a role are required to add the employee as a user",
    path: ["password"],
  });

export const updateEmployeeZodSchema = z
  .object(employeeFields)
  .partial()
  .extend({
    isActive: z.boolean().optional(),
    removeImage: z.boolean().optional(),
  });

export const attendanceZodSchema = z.object({
  date: zBusinessDate,
  employeeIds: z.array(z.string().uuid()).min(1, "Choose at least one employee").max(500),
  checkIn: zTime,
  checkOut: zTime.optional().nullable(),
  note: zOptionalText(500),
});

export const updateAttendanceZodSchema = z.object({
  checkIn: zTime,
  checkOut: zTime.optional().nullable(),
  status: z.enum(AttendanceStatus).optional(),
  note: zOptionalText(500),
});

export const holidayZodSchema = z
  .object({
    fromDate: zBusinessDate,
    toDate: zBusinessDate,
    note: zOptionalText(500),
  })
  .refine((v) => v.fromDate <= v.toDate, { message: "The end date is before the start date", path: ["toDate"] });

export const payrollZodSchema = z.object({
  date: zBusinessDate,
  month: zMonth.optional().nullable(),
  employeeId: z.string().uuid("Choose an employee"),
  // The default account is used when empty
  accountId: z.string().uuid("Invalid account").optional().nullable(),
  amount: zPositiveMoney,
  method: z.enum(PaymentMethod).default(PaymentMethod.CASH),
  note: zOptionalText(500),
});

export const hrmSettingZodSchema = z.object({
  hrmCheckIn: zTime,
  hrmCheckOut: zTime,
});

export type TCreateEmployeePayload = z.infer<typeof createEmployeeZodSchema>;
export type TUpdateEmployeePayload = z.infer<typeof updateEmployeeZodSchema>;
export type TAttendancePayload = z.infer<typeof attendanceZodSchema>;
export type TUpdateAttendancePayload = z.infer<typeof updateAttendanceZodSchema>;
export type THolidayPayload = z.infer<typeof holidayZodSchema>;
export type TPayrollPayload = z.infer<typeof payrollZodSchema>;
