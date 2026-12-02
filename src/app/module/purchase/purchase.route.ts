import { Router } from "express";
import { Role } from "../../../generated/prisma/enums";
import { IQueryParams } from "../../interfaces/query.interface";
import { checkAuth } from "../../middleware/checkAuth";
import { validateRequest } from "../../middleware/validateRequest";
import { handle, handlePage } from "../../shared/respond";
import { PurchaseService } from "./purchase.service";
import { purchasePaymentZodSchema, purchaseZodSchema } from "./purchase.validation";

const router = Router();

// Staff permissions are enforced per path/method in staffPermissions.ts
router.use(checkAuth(Role.ADMIN, Role.SUPER_ADMIN));

// Static paths before "/:id"
router.get(
  "/products",
  handle("Products retrieved", (req) =>
    PurchaseService.searchProducts(req.query.q as string | undefined, req.query.warehouseId as string | undefined),
  ),
);
router.patch(
  "/payments/:paymentId",
  validateRequest(purchasePaymentZodSchema),
  handle("Payment updated", (req) =>
    PurchaseService.updatePayment(req.params.paymentId as string, req.body, req.user.userId),
  ),
);
router.delete(
  "/payments/:paymentId",
  handle("Payment deleted", (req) => PurchaseService.deletePayment(req.params.paymentId as string)),
);

router.get(
  "/",
  handlePage("Purchases retrieved", (req) => PurchaseService.getPurchases(req.query as IQueryParams, req.user)),
);
router.post(
  "/",
  validateRequest(purchaseZodSchema),
  handle("Purchase created", (req) => PurchaseService.createPurchase(req.body, req.user.userId), 201),
);
router.get("/:id/payments", handle("Payments retrieved", (req) => PurchaseService.getPayments(req.params.id as string)));
router.post(
  "/:id/payments",
  validateRequest(purchasePaymentZodSchema),
  handle("Payment added", (req) => PurchaseService.addPayment(req.params.id as string, req.body, req.user.userId), 201),
);
router.get("/:id", handle("Purchase retrieved", (req) => PurchaseService.getPurchaseById(req.params.id as string)));
router.patch(
  "/:id",
  validateRequest(purchaseZodSchema),
  handle("Purchase updated", (req) => PurchaseService.updatePurchase(req.params.id as string, req.body, req.user.userId)),
);
router.delete(
  "/:id",
  handle("Purchase deleted; its stock and payments were undone", (req) =>
    PurchaseService.deletePurchase(req.params.id as string),
  ),
);

export const PurchaseRoutes = router;
