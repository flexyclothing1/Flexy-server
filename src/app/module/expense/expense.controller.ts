import { IQueryParams } from "../../interfaces/query.interface";
import { handle, handlePage } from "../../shared/respond";
import { ExpenseService } from "./expense.service";

// ── Expense categories ───────────────────────────────────────────────

const createCategory = handle("Expense category created successfully", (req) => ExpenseService.createCategory(req.body), 201);

const getMyCategories = handlePage("Expense categories fetched successfully", (req) =>
  ExpenseService.getMyCategories(req.query as IQueryParams),
);

const updateCategory = handle("Expense category updated successfully", (req) =>
  ExpenseService.updateCategory(req.params.id as string, req.body),
);

const deleteCategory = handle("Expense category deactivated", (req) => ExpenseService.deleteCategory(req.params.id as string));

const bulkDeleteCategories = handle("Expense categories deactivated", (req) =>
  ExpenseService.bulkDeleteCategories(req.body.ids),
);

const importCategories = handle("Expense categories imported", (req) => ExpenseService.importCategories(req.file));

// ── Expenses ─────────────────────────────────────────────────────────

const createExpense = handle("Expense created successfully", (req) => ExpenseService.createExpense(req.body, req.user.userId), 201);

const getMyExpenses = handlePage("Expenses fetched successfully", (req) =>
  ExpenseService.getMyExpenses(req.query as IQueryParams, req.user),
);

const updateExpense = handle("Expense updated successfully", (req) =>
  ExpenseService.updateExpense(req.params.id as string, req.body, req.user.userId),
);

const deleteExpense = handle("Expense deleted successfully", (req) => ExpenseService.deleteExpense(req.params.id as string));

const getExpenseReportSummary = handle("Expense report summary fetched successfully", () =>
  ExpenseService.getExpenseReportSummary(),
);

export const ExpenseController = {
  createCategory,
  getMyCategories,
  updateCategory,
  deleteCategory,
  bulkDeleteCategories,
  importCategories,
  createExpense,
  getMyExpenses,
  updateExpense,
  deleteExpense,
  getExpenseReportSummary,
};
