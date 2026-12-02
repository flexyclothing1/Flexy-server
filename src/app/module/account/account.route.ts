import { Router } from "express";
import { Role } from "../../../generated/prisma/enums";
import { IQueryParams } from "../../interfaces/query.interface";
import { checkAuth } from "../../middleware/checkAuth";
import { validateRequest } from "../../middleware/validateRequest";
import { handle, handlePage } from "../../shared/respond";
import { AccountService } from "./account.service";
import { createAccountZodSchema, erpSettingZodSchema, updateAccountZodSchema } from "./account.validation";

const router = Router();

// Staff permissions are enforced per path/method in staffPermissions.ts
router.use(checkAuth(Role.ADMIN, Role.SUPER_ADMIN));

// Static paths before "/:id"
router.get("/options", handle("Accounts retrieved", () => AccountService.getAccountOptions()));
router.get("/balance-sheet", handle("Balance sheet retrieved", () => AccountService.getBalanceSheet()));
router.get(
  "/statement",
  handle("Account statement retrieved", (req) => AccountService.getAccountStatement(req.query as Record<string, string>)),
);
router.get("/settings", handle("ERP settings retrieved", () => AccountService.getSettings()));
router.patch(
  "/settings",
  validateRequest(erpSettingZodSchema),
  handle("ERP settings updated", (req) => AccountService.updateSettings(req.body)),
);

router.get("/", handlePage("Accounts retrieved", (req) => AccountService.getAccounts(req.query as IQueryParams)));
router.post(
  "/",
  validateRequest(createAccountZodSchema),
  handle("Account created", (req) => AccountService.createAccount(req.body, req.user.userId), 201),
);
router.get("/:id", handle("Account retrieved", (req) => AccountService.getAccountById(req.params.id as string)));
router.patch(
  "/:id",
  validateRequest(updateAccountZodSchema),
  handle("Account updated", (req) => AccountService.updateAccount(req.params.id as string, req.body, req.user.userId)),
);
router.patch("/:id/default", handle("Default account changed", (req) => AccountService.makeDefault(req.params.id as string)));
router.delete("/:id", handle("Account deactivated", (req) => AccountService.deleteAccount(req.params.id as string)));

export const AccountRoutes = router;
