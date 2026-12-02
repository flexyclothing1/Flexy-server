import status from "http-status";
import { Prisma } from "../../../generated/prisma/client";
import { AttendanceStatus } from "../../../generated/prisma/enums";
import AppError from "../../errorHelpers/AppError";
import { IQueryParams } from "../../interfaces/query.interface";
import { IRequestUser } from "../../interfaces/requestUser";
import { getErpSetting, parseCalendarDate, scopeWhere } from "../../lib/erp";
import { prisma } from "../../lib/prisma";
import { QueryBuilder } from "../../utils/QueryBuilder";
import { TAttendancePayload, TUpdateAttendancePayload } from "./hrm.validation";

// PRESENT when checking in at or before the official time, else LATE
const statusFor = (checkIn: string, officialCheckIn: string) =>
  checkIn <= officialCheckIn ? AttendanceStatus.PRESENT : AttendanceStatus.LATE;

// One record per employee per day: employees who already have one are skipped
const createAttendance = async (payload: TAttendancePayload, userId: string) => {
  const setting = await getErpSetting();
  const date = parseCalendarDate(payload.date);
  const employees = await prisma.employee.findMany({
    where: { id: { in: payload.employeeIds }, isActive: true },
    select: { id: true, name: true },
  });
  if (employees.length === 0) throw new AppError(status.BAD_REQUEST, "No active employee selected");

  const result = await prisma.attendance.createMany({
    data: employees.map((e) => ({
      date,
      employeeId: e.id,
      checkIn: payload.checkIn,
      checkOut: payload.checkOut ?? null,
      status: statusFor(payload.checkIn, setting.hrmCheckIn),
      note: payload.note,
      createdById: userId,
    })),
    skipDuplicates: true,
  });
  return { created: result.count, skipped: employees.length - result.count };
};

const updateAttendance = async (id: string, payload: TUpdateAttendancePayload) => {
  const existing = await prisma.attendance.findUnique({ where: { id } });
  if (!existing) throw new AppError(status.NOT_FOUND, "Attendance not found");
  const setting = await getErpSetting();
  return prisma.attendance.update({
    where: { id },
    data: {
      checkIn: payload.checkIn,
      checkOut: payload.checkOut ?? null,
      status: payload.status ?? statusFor(payload.checkIn, setting.hrmCheckIn),
      note: payload.note,
    },
  });
};

const deleteAttendances = async (ids: string[]) => {
  const result = await prisma.attendance.deleteMany({ where: { id: { in: ids } } });
  return { deleted: result.count };
};

// ?date | ?from&to, ?employeeId, ?departmentId, ?status
const getAttendances = async (queryParams: IQueryParams, user?: IRequestUser) => {
  const { date, from, to, employeeId, departmentId, status: statusFilter, ...params } = queryParams;
  const where: Prisma.AttendanceWhereInput = {
    ...(date && { date: parseCalendarDate(date) }),
    ...((from || to) && {
      date: { ...(from && { gte: parseCalendarDate(from) }), ...(to && { lte: parseCalendarDate(to) }) },
    }),
    ...(employeeId && { employeeId }),
    ...(departmentId && { employee: { departmentId } }),
    ...(statusFilter && { status: statusFilter as AttendanceStatus }),
    ...(await scopeWhere(user)),
  };
  return new QueryBuilder(prisma.attendance, { sortBy: "date", ...params }, { searchableFields: ["employee.name", "note"] })
    .search()
    .where(where)
    .include({
      employee: { select: { id: true, name: true, department: { select: { name: true } } } },
      createdBy: { select: { id: true, name: true } },
    })
    .sort()
    .paginate()
    .execute();
};

export const AttendanceService = { createAttendance, updateAttendance, deleteAttendances, getAttendances };
