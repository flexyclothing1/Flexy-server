// Shared helpers for the ERP modules (accounting, purchase, HRM, reports)
import status from "http-status";
import { Prisma } from "../../generated/prisma/client";
import AppError from "../errorHelpers/AppError";
import { IRequestUser } from "../interfaces/requestUser";
import { prisma } from "./prisma";
import { parseBusinessDate, Tx } from "./inventory";

export const D = (value: Prisma.Decimal | number | string | null | undefined) =>
  new Prisma.Decimal(value ?? 0);
export const round2 = (value: Prisma.Decimal) => value.toDecimalPlaces(2);
export const ZERO = new Prisma.Decimal(0);
export const sumDecimal = <T>(rows: T[], pick: (row: T) => Prisma.Decimal | number | null | undefined) =>
  rows.reduce((sum, row) => sum.plus(D(pick(row))), D(0));

const DAY_MS = 24 * 60 * 60 * 1000;
const BD_OFFSET_MS = 6 * 60 * 60 * 1000;

// { gte, lt } for business dates "YYYY-MM-DD" (both ends inclusive)
export const dateRange = (from?: string, to?: string) => {
  if (!from && !to) return undefined;
  return {
    ...(from && { gte: parseBusinessDate(from) }),
    ...(to && { lt: new Date(parseBusinessDate(to).getTime() + DAY_MS) }),
  };
};

// Today in Bangladesh time, "YYYY-MM-DD"
export const todayBusinessDate = () => new Date(Date.now() + BD_OFFSET_MS).toISOString().slice(0, 10);

// Business day ("YYYY-MM-DD") of a stored timestamp
export const businessDayOf = (date: Date) => new Date(date.getTime() + BD_OFFSET_MS).toISOString().slice(0, 10);

// "@db.Date" columns are stored as UTC midnight of the calendar day
export const parseCalendarDate = (date: string) => {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (isNaN(parsed.getTime())) throw new AppError(status.BAD_REQUEST, "Invalid date");
  return parsed;
};

// "2026-10" -> first day of that month and of the next, in business time
export const monthRange = (month: string) => {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) throw new AppError(status.BAD_REQUEST, "Month must be YYYY-MM");
  const year = Number(match[1]);
  const m = Number(match[2]);
  const next = m === 12 ? `${year + 1}-01` : `${year}-${String(m + 1).padStart(2, "0")}`;
  return { gte: parseBusinessDate(`${month}-01`), lt: parseBusinessDate(`${next}-01`) };
};

// ── Settings ─────────────────────────────────────────────────────────

export const getErpSetting = async (client: Tx | typeof prisma = prisma) => {
  const existing = await client.erpSetting.findUnique({ where: { id: "default" } });
  return existing ?? client.erpSetting.create({ data: { id: "default" } });
};

// Staff data scope: with staffAccess "OWN", a staff member (an ADMIN with a
// staff role) only sees documents they created. Full admins see everything.
export const scopeWhere = async (user: IRequestUser | undefined) => {
  if (!user?.staffPermissions) return {};
  const setting = await getErpSetting();
  return setting.staffAccess === "OWN" ? { createdById: user.userId } : {};
};

// Plain-JSON number for API responses that do maths on the client
export const num = (value: Prisma.Decimal | number | null | undefined) => Number(value ?? 0);
