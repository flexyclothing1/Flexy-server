// Demo data for the accounting and HRM modules: 2 money accounts, expense
// categories, a few expenses, departments and employees. Goes through the
// services so the money ledger stays consistent. Safe to re-run: skips rows
// that already exist.
// Run: npx tsx src/scripts/seedErp.ts
import { prisma } from "../app/lib/prisma";
import { todayBusinessDate } from "../app/lib/erp";
import { AccountService } from "../app/module/account/account.service";
import { ExpenseService } from "../app/module/expense/expense.service";
import { DepartmentService } from "../app/module/hrm/department.service";

async function main() {
  const admin = await prisma.user.findFirst({ where: { role: "SUPER_ADMIN", isDeleted: false }, select: { id: true } });
  if (!admin) throw new Error("No super admin found; run the main seed first");

  // Money accounts (the first one becomes the default)
  const accounts = [
    { accountNo: "CASH-001", name: "Cash", initialBalance: 50000, note: "Shop cash drawer" },
    { accountNo: "BKASH-01", name: "bKash Merchant", initialBalance: 10000, note: "Online payments" },
  ];
  for (const account of accounts) {
    const exists = await prisma.moneyAccount.findFirst({ where: { accountNo: account.accountNo, isActive: true } });
    if (!exists) await AccountService.createAccount(account, admin.id);
  }

  // Map online payment methods to the bKash account, COD and POS cash to Cash
  const [cash, bkash] = await Promise.all(
    accounts.map((a) => prisma.moneyAccount.findFirstOrThrow({ where: { accountNo: a.accountNo, isActive: true } })),
  );
  await AccountService.updateSettings({
    paymentAccounts: { COD: cash.id, CASH: cash.id, BKASH: bkash.id, SSLCOMMERZ: bkash.id },
  });

  // Expense categories and expenses
  const categories = ["Rent", "Utilities", "Transport", "Packaging"];
  for (const name of categories) {
    const exists = await prisma.expenseCategory.findFirst({ where: { name, isActive: true } });
    if (!exists) await ExpenseService.createCategory({ name });
  }
  if ((await prisma.expense.count({ where: { accountId: { not: null } } })) === 0) {
    const rent = await prisma.expenseCategory.findFirstOrThrow({ where: { name: "Rent", isActive: true } });
    const utilities = await prisma.expenseCategory.findFirstOrThrow({ where: { name: "Utilities", isActive: true } });
    const date = todayBusinessDate();
    await ExpenseService.createExpense({ categoryId: rent.id, name: "Shop rent", amount: 15000, date, accountId: cash.id, note: null }, admin.id);
    await ExpenseService.createExpense(
      { categoryId: utilities.id, name: "Electricity bill", amount: 3200.5, date, accountId: cash.id, note: null },
      admin.id,
    );
  }

  // Departments and employees
  for (const name of ["Sales", "Warehouse", "Accounts"]) {
    const exists = await prisma.department.findFirst({ where: { name, isActive: true } });
    if (!exists) await DepartmentService.createDepartment({ name });
  }
  const employees = [
    { name: "Arif Hasan", email: "arif@flexy.test", phone: "01711100001", department: "Sales", designation: "Sales Executive", basicSalary: 18000 },
    { name: "Mitu Akter", email: "mitu@flexy.test", phone: "01711100002", department: "Warehouse", designation: "Store Keeper", basicSalary: 15000 },
    { name: "Rakib Khan", email: "rakib@flexy.test", phone: "01711100003", department: "Accounts", designation: "Accountant", basicSalary: 22000 },
  ];
  for (const { department, ...employee } of employees) {
    const exists = await prisma.employee.findFirst({ where: { email: employee.email, isActive: true } });
    if (exists) continue;
    const dept = await prisma.department.findFirstOrThrow({ where: { name: department, isActive: true } });
    await prisma.employee.create({ data: { ...employee, departmentId: dept.id } });
  }

  console.log("ERP demo data ready.");
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
