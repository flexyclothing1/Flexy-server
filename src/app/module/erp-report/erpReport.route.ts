import { Router } from "express";
import { Role } from "../../../generated/prisma/enums";
import { checkAuth } from "../../middleware/checkAuth";
import { handle } from "../../shared/respond";
import { ErpReportService as S } from "./erpReport.service";

const router = Router();
type Q = Record<string, string | undefined>;
const q = (req: { query: unknown }) => req.query as Q;

// Staff permissions are enforced per path/method in staffPermissions.ts
router.use(checkAuth(Role.ADMIN, Role.SUPER_ADMIN));

router.get("/dashboard", handle("Dashboard retrieved", (req) => S.getDashboard(q(req), req.user)));
router.get("/profit-loss", handle("Profit and loss retrieved", (req) => S.getProfitLoss(q(req))));
router.get("/best-sellers", handle("Best sellers retrieved", (req) => S.getBestSellers(q(req))));

router.get("/purchase/daily", handle("Daily purchase retrieved", (req) => S.getDailyPurchase(q(req))));
router.get("/purchase/monthly", handle("Monthly purchase retrieved", (req) => S.getMonthlyPurchase(q(req))));
router.get("/purchase/products", handle("Purchase report retrieved", (req) => S.getPurchaseProducts(q(req))));
router.get("/sale/daily", handle("Daily sale retrieved", (req) => S.getDailySale(q(req))));
router.get("/sale/monthly", handle("Monthly sale retrieved", (req) => S.getMonthlySale(q(req))));

router.get("/payments", handle("Payment report retrieved", (req) => S.getPaymentReport(q(req))));
router.get("/due", handle("Due report retrieved", (req) => S.getDueReport(q(req))));
router.get("/supplier", handle("Supplier report retrieved", (req) => S.getSupplierReport(q(req))));

router.get("/expiry", handle("Expiry report retrieved", (req) => S.getExpiryReport(q(req))));
router.get("/warehouse", handle("Warehouse report retrieved", (req) => S.getWarehouseReport(q(req))));

router.get("/attendance", handle("Attendance report retrieved", (req) => S.getAttendanceReport(q(req))));
router.get("/payroll", handle("Payroll report retrieved", (req) => S.getPayrollReport(q(req))));
router.get("/users", handle("Users retrieved", () => S.getUserOptions()));
router.get("/user", handle("User report retrieved", (req) => S.getUserReport(q(req))));

export const ErpReportRoutes = router;
