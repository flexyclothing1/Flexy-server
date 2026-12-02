import { Router } from "express";
import { Role } from "../../../generated/prisma/enums";
import { IQueryParams } from "../../interfaces/query.interface";
import { checkAuth } from "../../middleware/checkAuth";
import { validateRequest } from "../../middleware/validateRequest";
import { handle, handlePage } from "../../shared/respond";
import { MoneyTransferService, moneyTransferZodSchema } from "./moneyTransfer.service";

const router = Router();

// Staff permissions are enforced per path/method in staffPermissions.ts
router.use(checkAuth(Role.ADMIN, Role.SUPER_ADMIN));

router.get(
  "/",
  handlePage("Money transfers retrieved", (req) => MoneyTransferService.getTransfers(req.query as IQueryParams)),
);
router.post(
  "/",
  validateRequest(moneyTransferZodSchema),
  handle("Money transfer created", (req) => MoneyTransferService.createTransfer(req.body, req.user.userId), 201),
);
router.get("/:id", handle("Money transfer retrieved", (req) => MoneyTransferService.getTransferById(req.params.id as string)));
router.patch(
  "/:id",
  validateRequest(moneyTransferZodSchema),
  handle("Money transfer updated", (req) =>
    MoneyTransferService.updateTransfer(req.params.id as string, req.body, req.user.userId),
  ),
);
router.delete(
  "/:id",
  handle("Money transfer deleted", (req) => MoneyTransferService.deleteTransfer(req.params.id as string)),
);

export const MoneyTransferRoutes = router;
