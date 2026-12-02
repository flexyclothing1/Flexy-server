import { Router } from "express";
import { Role } from "../../../generated/prisma/enums";
import { IQueryParams } from "../../interfaces/query.interface";
import { checkAuth } from "../../middleware/checkAuth";
import { validateRequest } from "../../middleware/validateRequest";
import { handle, handlePage } from "../../shared/respond";
import { PurchaseReturnService, purchaseReturnZodSchema } from "./purchaseReturn.service";

const router = Router();

// Staff permissions are enforced per path/method in staffPermissions.ts
router.use(checkAuth(Role.ADMIN, Role.SUPER_ADMIN));

router.get(
  "/",
  handlePage("Purchase returns retrieved", (req) => PurchaseReturnService.getReturns(req.query as IQueryParams, req.user)),
);
router.post(
  "/",
  validateRequest(purchaseReturnZodSchema),
  handle("Purchase return created", (req) => PurchaseReturnService.createReturn(req.body, req.user.userId), 201),
);
router.get("/:id", handle("Purchase return retrieved", (req) => PurchaseReturnService.getReturnById(req.params.id as string)));
router.patch(
  "/:id",
  validateRequest(purchaseReturnZodSchema),
  handle("Purchase return updated", (req) =>
    PurchaseReturnService.updateReturn(req.params.id as string, req.body, req.user.userId),
  ),
);
router.delete(
  "/:id",
  handle("Purchase return deleted; its stock and refund were undone", (req) =>
    PurchaseReturnService.deleteReturn(req.params.id as string),
  ),
);

export const PurchaseReturnRoutes = router;
