import status from "http-status";
import { Prisma } from "../../../generated/prisma/client";
import { TxDirection } from "../../../generated/prisma/enums";
import AppError from "../../errorHelpers/AppError";
import { IQueryParams } from "../../interfaces/query.interface";
import { IRequestUser } from "../../interfaces/requestUser";
import { D, dateRange, scopeWhere } from "../../lib/erp";
import { nextReference, parseBusinessDate, Tx } from "../../lib/inventory";
import { assertActiveAccount, getDefaultAccountId, postTransaction, reverseTransactions } from "../../lib/ledger";
import { prisma } from "../../lib/prisma";
import { sendEmail } from "../../utils/email";
import { QueryBuilder } from "../../utils/QueryBuilder";
import { TPayrollPayload } from "./hrm.validation";

const include = {
  employee: { select: { id: true, name: true, email: true, department: { select: { id: true, name: true } } } },
  account: { select: { id: true, name: true, accountNo: true } },
  createdBy: { select: { id: true, name: true } },
};

const resolve = async (tx: Tx, payload: TPayrollPayload) => {
  const employee = await tx.employee.findUnique({ where: { id: payload.employeeId }, select: { id: true, name: true } });
  if (!employee) throw new AppError(status.BAD_REQUEST, "The selected employee no longer exists");
  const accountId = payload.accountId || (await getDefaultAccountId(tx));
  if (!accountId) throw new AppError(status.BAD_REQUEST, "Create a money account first (Accounting > Accounts)");
  await assertActiveAccount(tx, accountId);
  return { employee, accountId };
};

// Every payroll debits its account (sourceType PAYROLL)
const post = (
  tx: Tx,
  payroll: { id: string; referenceNo: string; accountId: string; amount: Prisma.Decimal; date: Date; month: string | null },
  employeeName: string,
  userId: string,
) =>
  postTransaction(tx, {
    accountId: payroll.accountId,
    direction: TxDirection.DEBIT,
    amount: payroll.amount,
    date: payroll.date,
    sourceType: "PAYROLL",
    sourceId: payroll.id,
    reference: payroll.referenceNo,
    note: `Salary for ${employeeName}${payroll.month ? ` (${payroll.month})` : ""}`,
    userId,
  });

// Payslip summary to the employee (non-blocking)
const emailPayslip = (payroll: Prisma.PayrollGetPayload<{ include: typeof include }>) =>
  sendEmail({
    to: payroll.employee.email,
    subject: `Payslip ${payroll.referenceNo}`,
    templateName: "payslip",
    templateData: {
      name: payroll.employee.name,
      referenceNo: payroll.referenceNo,
      date: payroll.date.toISOString().slice(0, 10),
      month: payroll.month,
      amount: payroll.amount.toFixed(2),
      method: payroll.method.replace("_", " ").toLowerCase(),
      note: payroll.note,
    },
  }).catch(() => undefined);

const data = (payload: TPayrollPayload, accountId: string) => ({
  date: parseBusinessDate(payload.date),
  month: payload.month ?? null,
  employeeId: payload.employeeId,
  accountId,
  amount: D(payload.amount),
  method: payload.method,
  note: payload.note,
});

const createPayroll = async (payload: TPayrollPayload, userId: string) => {
  const payroll = await prisma.$transaction(async (tx) => {
    const { employee, accountId } = await resolve(tx, payload);
    const created = await tx.payroll.create({
      data: { referenceNo: await nextReference(tx, "payroll"), ...data(payload, accountId), createdById: userId },
    });
    await post(tx, created, employee.name, userId);
    return tx.payroll.findUniqueOrThrow({ where: { id: created.id }, include });
  });
  emailPayslip(payroll);
  return payroll;
};

const updatePayroll = (id: string, payload: TPayrollPayload, userId: string) =>
  prisma.$transaction(async (tx) => {
    if (!(await tx.payroll.findUnique({ where: { id }, select: { id: true } }))) {
      throw new AppError(status.NOT_FOUND, "Payroll not found");
    }
    const { employee, accountId } = await resolve(tx, payload);
    await reverseTransactions(tx, "PAYROLL", id);
    const updated = await tx.payroll.update({ where: { id }, data: data(payload, accountId) });
    await post(tx, updated, employee.name, userId);
    return tx.payroll.findUniqueOrThrow({ where: { id }, include });
  });

const deletePayroll = (id: string) =>
  prisma.$transaction(async (tx) => {
    const payroll = await tx.payroll.findUnique({ where: { id }, select: { id: true, referenceNo: true } });
    if (!payroll) throw new AppError(status.NOT_FOUND, "Payroll not found");
    await reverseTransactions(tx, "PAYROLL", id);
    await tx.payroll.delete({ where: { id } });
    return payroll;
  });

// ?from&to, ?month, ?employeeId, ?departmentId, ?accountId
const getPayrolls = async (queryParams: IQueryParams, user?: IRequestUser) => {
  const { from, to, month, employeeId, departmentId, accountId, ...params } = queryParams;
  const range = dateRange(from, to);
  return new QueryBuilder(prisma.payroll, { sortBy: "date", ...params }, {
    searchableFields: ["referenceNo", "note", "employee.name"],
  })
    .search()
    .where({
      ...(range && { date: range }),
      ...(month && { month }),
      ...(employeeId && { employeeId }),
      ...(departmentId && { employee: { departmentId } }),
      ...(accountId && { accountId }),
      ...(await scopeWhere(user)),
    })
    .include(include)
    .sort()
    .paginate()
    .execute();
};

export const PayrollService = { createPayroll, updatePayroll, deletePayroll, getPayrolls };
