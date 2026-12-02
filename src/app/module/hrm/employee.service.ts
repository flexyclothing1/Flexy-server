/* eslint-disable @typescript-eslint/no-explicit-any */
import status from "http-status";
import { Prisma } from "../../../generated/prisma/client";
import { UserStatus } from "../../../generated/prisma/enums";
import { deleteFileFromCloudinary } from "../../config/cloudinary.config";
import AppError from "../../errorHelpers/AppError";
import { IQueryParams } from "../../interfaces/query.interface";
import { D } from "../../lib/erp";
import { parseBusinessDate, Tx } from "../../lib/inventory";
import { prisma } from "../../lib/prisma";
import { QueryBuilder } from "../../utils/QueryBuilder";
import { StaffService } from "../staff/staff.service";
import { TCreateEmployeePayload, TUpdateEmployeePayload } from "./hrm.validation";

const lock = (tx: Tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('employees'))`;

// Email is unique among active employees
const assertEmailFree = async (tx: Tx, email: string, excludeId?: string) => {
  const clash = await tx.employee.findFirst({
    where: { isActive: true, email: { equals: email, mode: "insensitive" }, ...(excludeId && { id: { not: excludeId } }) },
    select: { id: true },
  });
  if (clash) throw new AppError(status.CONFLICT, `An employee with email "${email}" already exists`);
};

const assertDepartment = async (tx: Tx, id: string) => {
  const department = await tx.department.findUnique({ where: { id }, select: { isActive: true } });
  if (!department?.isActive) throw new AppError(status.BAD_REQUEST, "Choose an active department");
};

const include = {
  department: { select: { id: true, name: true } },
  user: { select: { id: true, email: true, status: true, staffRole: { select: { id: true, name: true } } } },
};

const fields = (payload: Partial<TCreateEmployeePayload>) => ({
  ...(payload.name !== undefined && { name: payload.name }),
  ...(payload.email !== undefined && { email: payload.email }),
  ...(payload.phone !== undefined && { phone: payload.phone }),
  ...(payload.departmentId !== undefined && { departmentId: payload.departmentId }),
  ...(payload.address !== undefined && { address: payload.address }),
  ...(payload.city !== undefined && { city: payload.city }),
  ...(payload.country !== undefined && { country: payload.country }),
  ...(payload.designation !== undefined && { designation: payload.designation }),
  ...(payload.joiningDate !== undefined && {
    joiningDate: payload.joiningDate ? parseBusinessDate(payload.joiningDate) : null,
  }),
  ...(payload.basicSalary !== undefined && {
    basicSalary: payload.basicSalary === null ? null : D(payload.basicSalary),
  }),
});

// "Add as user" creates a staff login first (Better Auth cannot join our
// transaction); if saving the employee then fails, that login is removed.
const createEmployee = async (payload: TCreateEmployeePayload, file: Express.Multer.File | undefined) => {
  const { addAsUser, password, staffRoleId, ...data } = payload;

  await prisma.$transaction(async (tx) => {
    await assertEmailFree(tx, data.email);
    await assertDepartment(tx, data.departmentId);
  });

  let userId: string | null = null;
  if (addAsUser) {
    const staff = await StaffService.createStaff({
      name: data.name,
      email: data.email,
      phone: data.phone,
      password: password as string,
      staffRoleId: staffRoleId as string,
    });
    userId = staff?.id ?? null;
  }

  try {
    return await prisma.$transaction(async (tx) => {
      await lock(tx);
      await assertEmailFree(tx, data.email);
      return tx.employee.create({
        data: { ...(fields(data) as Prisma.EmployeeUncheckedCreateInput), userId, image: (file as any)?.path ?? null },
        include,
      });
    });
  } catch (error) {
    if (userId) await StaffService.deleteStaff(userId).catch(() => undefined);
    throw error;
  }
};

const updateEmployee = async (id: string, payload: TUpdateEmployeePayload, file: Express.Multer.File | undefined) => {
  const existing = await prisma.employee.findUnique({ where: { id } });
  if (!existing) throw new AppError(status.NOT_FOUND, "Employee not found");
  const { removeImage, isActive, ...data } = payload;

  const newImage: string | undefined = (file as any)?.path;
  const image = newImage ?? (removeImage ? null : undefined);

  const employee = await prisma.$transaction(async (tx) => {
    await lock(tx);
    if (isActive ?? existing.isActive) await assertEmailFree(tx, data.email ?? existing.email, id);
    if (data.departmentId) await assertDepartment(tx, data.departmentId);
    const updated = await tx.employee.update({
      where: { id },
      data: { ...fields(data), ...(isActive !== undefined && { isActive }), ...(image !== undefined && { image }) },
      include,
    });
    // Deactivating an employee also blocks their login
    if (isActive === false && existing.userId) await blockUser(tx, existing.userId);
    return updated;
  });

  if (image !== undefined && existing.image) await deleteFileFromCloudinary(existing.image);
  return employee;
};

const blockUser = async (tx: Tx, userId: string) => {
  await tx.user.update({ where: { id: userId }, data: { status: UserStatus.BLOCKED } });
  await tx.session.deleteMany({ where: { userId } });
};

// Soft delete; the linked login is blocked
const deleteEmployees = (ids: string[]) =>
  prisma.$transaction(async (tx) => {
    const employees = await tx.employee.findMany({ where: { id: { in: ids }, isActive: true } });
    await tx.employee.updateMany({ where: { id: { in: employees.map((e) => e.id) } }, data: { isActive: false } });
    for (const e of employees) if (e.userId) await blockUser(tx, e.userId);
    return { deactivated: employees.length };
  });

const getEmployees = (queryParams: IQueryParams) => {
  const { isActive, departmentId, ...params } = queryParams;
  return new QueryBuilder(prisma.employee, { sortBy: "name", sortOrder: "asc", ...params }, {
    searchableFields: ["name", "email", "phone", "designation"],
  })
    .search()
    .where({
      ...(isActive === "all" ? {} : { isActive: isActive !== "false" }),
      ...(departmentId && { departmentId }),
    })
    .include(include)
    .sort()
    .paginate()
    .execute();
};

const getEmployeeOptions = (departmentId?: string) =>
  prisma.employee.findMany({
    where: { isActive: true, ...(departmentId && { departmentId }) },
    orderBy: { name: "asc" },
    select: { id: true, name: true, email: true, basicSalary: true, departmentId: true, department: { select: { name: true } } },
  });

const getEmployeeById = async (id: string) => {
  const employee = await prisma.employee.findUnique({ where: { id }, include });
  if (!employee) throw new AppError(status.NOT_FOUND, "Employee not found");
  return employee;
};

export const EmployeeService = {
  createEmployee,
  updateEmployee,
  deleteEmployees,
  getEmployees,
  getEmployeeOptions,
  getEmployeeById,
};
