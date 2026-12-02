import status from "http-status";
import AppError from "../../errorHelpers/AppError";
import { IQueryParams } from "../../interfaces/query.interface";
import { Tx } from "../../lib/inventory";
import { prisma } from "../../lib/prisma";
import { QueryBuilder } from "../../utils/QueryBuilder";

const lock = (tx: Tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('departments'))`;

// Name is unique among active departments
const assertNameFree = async (tx: Tx, name: string, excludeId?: string) => {
  const clash = await tx.department.findFirst({
    where: { isActive: true, name: { equals: name, mode: "insensitive" }, ...(excludeId && { id: { not: excludeId } }) },
    select: { id: true },
  });
  if (clash) throw new AppError(status.CONFLICT, `A department named "${name}" already exists`);
};

const createDepartment = (payload: { name: string }) =>
  prisma.$transaction(async (tx) => {
    await lock(tx);
    await assertNameFree(tx, payload.name);
    return tx.department.create({ data: { name: payload.name } });
  });

const updateDepartment = (id: string, payload: { name: string; isActive?: boolean }) =>
  prisma.$transaction(async (tx) => {
    await lock(tx);
    const existing = await tx.department.findUnique({ where: { id } });
    if (!existing) throw new AppError(status.NOT_FOUND, "Department not found");
    if (payload.isActive ?? existing.isActive) await assertNameFree(tx, payload.name, id);
    return tx.department.update({ where: { id }, data: payload });
  });

const deleteDepartments = async (ids: string[]) => {
  const result = await prisma.department.updateMany({ where: { id: { in: ids }, isActive: true }, data: { isActive: false } });
  return { deactivated: result.count };
};

const getDepartments = (queryParams: IQueryParams) => {
  const { isActive, ...params } = queryParams;
  return new QueryBuilder(prisma.department, { sortBy: "name", sortOrder: "asc", ...params }, { searchableFields: ["name"] })
    .search()
    .where(isActive === "all" ? {} : { isActive: isActive !== "false" })
    .include({ _count: { select: { employees: { where: { isActive: true } } } } })
    .sort()
    .paginate()
    .execute();
};

const getDepartmentOptions = () =>
  prisma.department.findMany({ where: { isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true } });

export const DepartmentService = {
  createDepartment,
  updateDepartment,
  deleteDepartments,
  getDepartments,
  getDepartmentOptions,
};
