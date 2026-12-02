import status from "http-status";
import AppError from "../../errorHelpers/AppError";
import { IQueryParams } from "../../interfaces/query.interface";
import { IRequestUser } from "../../interfaces/requestUser";
import { parseCalendarDate } from "../../lib/erp";
import { prisma } from "../../lib/prisma";
import { sendEmail } from "../../utils/email";
import { QueryBuilder } from "../../utils/QueryBuilder";
import { THolidayPayload } from "./hrm.validation";

// Full admins, and staff with "holiday.approve", approve leave
export const canApproveHoliday = (user: IRequestUser) =>
  !user.staffPermissions || user.staffPermissions.includes("holiday.approve");

const include = {
  user: { select: { id: true, name: true, email: true } },
  approvedBy: { select: { id: true, name: true } },
};

// Anyone may request; an approver's own request is approved at once
const requestHoliday = (payload: THolidayPayload, user: IRequestUser) => {
  const approver = canApproveHoliday(user);
  return prisma.holiday.create({
    data: {
      userId: user.userId,
      fromDate: parseCalendarDate(payload.fromDate),
      toDate: parseCalendarDate(payload.toDate),
      note: payload.note,
      isApproved: approver,
      approvedById: approver ? user.userId : null,
    },
    include,
  });
};

const findOwnOrApprovable = async (id: string, user: IRequestUser) => {
  const holiday = await prisma.holiday.findUnique({ where: { id } });
  if (!holiday || (holiday.userId !== user.userId && !canApproveHoliday(user))) {
    throw new AppError(status.NOT_FOUND, "Leave request not found");
  }
  return holiday;
};

// Requesters may change their own request until it is approved
const updateHoliday = async (id: string, payload: THolidayPayload, user: IRequestUser) => {
  const holiday = await findOwnOrApprovable(id, user);
  if (holiday.isApproved && !canApproveHoliday(user)) {
    throw new AppError(status.BAD_REQUEST, "An approved leave can no longer be changed");
  }
  return prisma.holiday.update({
    where: { id },
    data: { fromDate: parseCalendarDate(payload.fromDate), toDate: parseCalendarDate(payload.toDate), note: payload.note },
    include,
  });
};

const deleteHoliday = async (id: string, user: IRequestUser) => {
  const holiday = await findOwnOrApprovable(id, user);
  if (holiday.isApproved && !canApproveHoliday(user)) {
    throw new AppError(status.BAD_REQUEST, "An approved leave can no longer be deleted");
  }
  await prisma.holiday.delete({ where: { id } });
  return { id };
};

// Emails the requester (non-blocking)
const approveHoliday = async (id: string, user: IRequestUser) => {
  const holiday = await prisma.holiday.update({
    where: { id },
    data: { isApproved: true, approvedById: user.userId },
    include,
  });
  sendEmail({
    to: holiday.user.email,
    subject: "Your leave request was approved",
    templateName: "holidayApproved",
    templateData: {
      name: holiday.user.name,
      fromDate: holiday.fromDate.toISOString().slice(0, 10),
      toDate: holiday.toDate.toISOString().slice(0, 10),
    },
  }).catch(() => undefined);
  return holiday;
};

// Approvers see every request; others only their own. ?isApproved, ?userId
const getHolidays = (queryParams: IQueryParams, user: IRequestUser) => {
  const { isApproved, userId, ...params } = queryParams;
  const approver = canApproveHoliday(user);
  return new QueryBuilder(prisma.holiday, { sortBy: "fromDate", ...params }, { searchableFields: ["note", "user.name"] })
    .search()
    .where({
      ...(approver ? userId && { userId } : { userId: user.userId }),
      ...(isApproved && { isApproved: isApproved === "true" }),
    })
    .include(include)
    .sort()
    .paginate()
    .execute();
};

// "My holidays": approved leave days of the user in one month ("YYYY-MM")
const getMyHolidays = async (month: string | undefined, user: IRequestUser) => {
  const value = month && /^\d{4}-\d{2}$/.test(month) ? month : new Date().toISOString().slice(0, 7);
  const start = parseCalendarDate(`${value}-01`);
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));

  const holidays = await prisma.holiday.findMany({
    where: { userId: user.userId, fromDate: { lt: end }, toDate: { gte: start } },
    orderBy: { fromDate: "asc" },
  });
  const days = new Set<string>();
  for (const h of holidays.filter((h) => h.isApproved)) {
    for (let d = new Date(Math.max(h.fromDate.getTime(), start.getTime())); d <= h.toDate && d < end; ) {
      days.add(d.toISOString().slice(0, 10));
      d = new Date(d.getTime() + 24 * 60 * 60 * 1000);
    }
  }
  return { month: value, approvedDays: [...days].sort(), requests: holidays };
};

export const HolidayService = {
  requestHoliday,
  updateHoliday,
  deleteHoliday,
  approveHoliday,
  getHolidays,
  getMyHolidays,
};
