# Changelog

## 2026-11-03 — ERP Phases 3–6 (Accounting, Purchase, HRM, Reports)

Migration: `20261103100000_erp_accounting_purchase_hrm` (keeps existing expenses: `price` → `amount` decimal, old rows get an `ER-…-OLD-…` reference).

**New models:** MoneyAccount, AccountTransaction (money ledger), Payment, MoneyTransfer, ErpSetting, Purchase, PurchaseItem, PurchaseReturn, PurchaseReturnItem, Department, Employee, Attendance, Holiday, Payroll. Expense gains referenceNo / accountId / warehouseId / createdById; ExpenseCategory gains code.

**Money rule:** every money change goes through `lib/ledger.ts` (`postTransaction` / `reverseTransactions`). Order payments post automatically (`lib/salePayment.ts`): PAID → SALE_PAYMENT credit, REFUNDED / item returns → SALE_RETURN debit, order delete undoes them. POS sales post at checkout.

**Routes:** `/accounts` (+ `/options`, `/balance-sheet`, `/statement`, `/settings`, `/:id/default`), `/money-transfers`, `/purchases` (+ `/products`, `/:id/payments`, `/payments/:paymentId`), `/purchase-returns`, `/hrm/{settings,departments,employees,attendances,holidays,payrolls}`, `/erp-reports/{dashboard,profit-loss,best-sellers,purchase/daily,purchase/monthly,purchase/products,sale/daily,sale/monthly,payments,due,supplier,expiry,warehouse,attendance,payroll,users,user}`, `/suppliers/:id/payments`, `/expenses/categories/{bulk-delete,import}`.

**Permissions:** purchase.view/create/update/delete/payment, purchaseReturn.manage, account.view/manage, moneyTransfer.manage, department.manage, employee.view/manage, attendance.manage, holiday.approve, payroll.manage, hrm.setting.

**Scripts:** `src/scripts/testPurchaseCalc.ts` (formula test), `src/scripts/checkLedgerConsistency.ts` (balances vs ledger), `src/scripts/seedErp.ts` (demo accounts, expenses, departments, employees).
