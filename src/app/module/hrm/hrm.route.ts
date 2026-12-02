import { Router } from "express";
import status from "http-status";
import AppError from "../../errorHelpers/AppError";
import { Role } from "../../../generated/prisma/enums";
import { multerUpload } from "../../config/multer.config";
import { IQueryParams } from "../../interfaces/query.interface";
import { getErpSetting } from "../../lib/erp";
import { zIds } from "../../lib/erpZod";
import { prisma } from "../../lib/prisma";
import { checkAuth } from "../../middleware/checkAuth";
import { validateRequest } from "../../middleware/validateRequest";
import { handle, handlePage } from "../../shared/respond";
import { AttendanceService } from "./attendance.service";
import { DepartmentService } from "./department.service";
import { EmployeeService } from "./employee.service";
import { HolidayService } from "./holiday.service";
import {
  attendanceZodSchema,
  createEmployeeZodSchema,
  departmentZodSchema,
  holidayZodSchema,
  hrmSettingZodSchema,
  payrollZodSchema,
  updateAttendanceZodSchema,
  updateEmployeeZodSchema,
} from "./hrm.validation";
import { PayrollService } from "./payroll.service";

const router = Router();
const q = (req: { query: unknown }) => req.query as IQueryParams;
const id = (req: { params: Record<string, unknown> }) => req.params.id as string;

// Staff permissions are enforced per path/method in staffPermissions.ts
router.use(checkAuth(Role.ADMIN, Role.SUPER_ADMIN));

// ── Settings (official working hours) ────────────────────────────────
router.get("/settings", handle("HRM settings retrieved", () => getErpSetting()));
router.patch(
  "/settings",
  validateRequest(hrmSettingZodSchema),
  handle("HRM settings updated", (req) =>
    getErpSetting().then(() => prisma.erpSetting.update({ where: { id: "default" }, data: req.body })),
  ),
);

// ── Departments ──────────────────────────────────────────────────────
router.get("/departments/options", handle("Departments retrieved", () => DepartmentService.getDepartmentOptions()));
router.get("/departments", handlePage("Departments retrieved", (req) => DepartmentService.getDepartments(q(req))));
router.post(
  "/departments",
  validateRequest(departmentZodSchema),
  handle("Department created", (req) => DepartmentService.createDepartment(req.body), 201),
);
router.post(
  "/departments/bulk-delete",
  validateRequest(zIds),
  handle("Departments deactivated", (req) => DepartmentService.deleteDepartments(req.body.ids)),
);
router.patch(
  "/departments/:id",
  validateRequest(departmentZodSchema),
  handle("Department updated", (req) => DepartmentService.updateDepartment(id(req), req.body)),
);
router.delete("/departments/:id", handle("Department deactivated", (req) => DepartmentService.deleteDepartments([id(req)])));

// ── Employees ────────────────────────────────────────────────────────
const imageUpload = multerUpload.single("image");
router.get(
  "/employees/options",
  handle("Employees retrieved", (req) => EmployeeService.getEmployeeOptions(req.query.departmentId as string | undefined)),
);
router.get("/employees", handlePage("Employees retrieved", (req) => EmployeeService.getEmployees(q(req))));
router.post(
  "/employees",
  imageUpload,
  validateRequest(createEmployeeZodSchema),
  handle(
    "Employee created",
    (req) => {
      // A login can carry any staff role, so only full admins may create one
      if (req.body.addAsUser && req.user.staffPermissions) {
        throw new AppError(status.FORBIDDEN, "Only a full admin can add an employee as a user");
      }
      return EmployeeService.createEmployee(req.body, req.file);
    },
    201,
  ),
);
router.post(
  "/employees/bulk-delete",
  validateRequest(zIds),
  handle("Employees deactivated", (req) => EmployeeService.deleteEmployees(req.body.ids)),
);
router.get("/employees/:id", handle("Employee retrieved", (req) => EmployeeService.getEmployeeById(id(req))));
router.patch(
  "/employees/:id",
  imageUpload,
  validateRequest(updateEmployeeZodSchema),
  handle("Employee updated", (req) => EmployeeService.updateEmployee(id(req), req.body, req.file)),
);
router.delete("/employees/:id", handle("Employee deactivated", (req) => EmployeeService.deleteEmployees([id(req)])));

// ── Attendance ───────────────────────────────────────────────────────
router.get("/attendances", handlePage("Attendance retrieved", (req) => AttendanceService.getAttendances(q(req), req.user)));
router.post(
  "/attendances",
  validateRequest(attendanceZodSchema),
  handle("Attendance saved", (req) => AttendanceService.createAttendance(req.body, req.user.userId), 201),
);
router.post(
  "/attendances/bulk-delete",
  validateRequest(zIds),
  handle("Attendance deleted", (req) => AttendanceService.deleteAttendances(req.body.ids)),
);
router.patch(
  "/attendances/:id",
  validateRequest(updateAttendanceZodSchema),
  handle("Attendance updated", (req) => AttendanceService.updateAttendance(id(req), req.body)),
);
router.delete("/attendances/:id", handle("Attendance deleted", (req) => AttendanceService.deleteAttendances([id(req)])));

// ── Holidays / leave ─────────────────────────────────────────────────
router.get("/holidays/my", handle("Holidays retrieved", (req) => HolidayService.getMyHolidays(req.query.month as string, req.user)));
router.get("/holidays", handlePage("Leave requests retrieved", (req) => HolidayService.getHolidays(q(req), req.user)));
router.post(
  "/holidays",
  validateRequest(holidayZodSchema),
  handle("Leave request saved", (req) => HolidayService.requestHoliday(req.body, req.user), 201),
);
router.patch("/holidays/:id/approve", handle("Leave approved", (req) => HolidayService.approveHoliday(id(req), req.user)));
router.patch(
  "/holidays/:id",
  validateRequest(holidayZodSchema),
  handle("Leave request updated", (req) => HolidayService.updateHoliday(id(req), req.body, req.user)),
);
router.delete("/holidays/:id", handle("Leave request deleted", (req) => HolidayService.deleteHoliday(id(req), req.user)));

// ── Payroll ──────────────────────────────────────────────────────────
router.get("/payrolls", handlePage("Payroll retrieved", (req) => PayrollService.getPayrolls(q(req), req.user)));
router.post(
  "/payrolls",
  validateRequest(payrollZodSchema),
  handle("Payroll saved", (req) => PayrollService.createPayroll(req.body, req.user.userId), 201),
);
router.patch(
  "/payrolls/:id",
  validateRequest(payrollZodSchema),
  handle("Payroll updated", (req) => PayrollService.updatePayroll(id(req), req.body, req.user.userId)),
);
router.delete("/payrolls/:id", handle("Payroll deleted", (req) => PayrollService.deletePayroll(id(req))));

export const HrmRoutes = router;
