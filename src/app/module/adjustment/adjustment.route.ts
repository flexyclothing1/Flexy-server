import { Router } from "express";
import { Role } from "../../../generated/prisma/enums";
import { checkAuth } from "../../middleware/checkAuth";
import { validateRequest } from "../../middleware/validateRequest";
import { AdjustmentController } from "./adjustment.controller";
import { adjustmentZodSchema } from "./adjustment.validation";

const router = Router();

// Staff permissions are enforced per path/method in staffPermissions.ts
router.use(checkAuth(Role.ADMIN, Role.SUPER_ADMIN));

router.get("/", AdjustmentController.getAdjustments);
router.post("/", validateRequest(adjustmentZodSchema), AdjustmentController.createAdjustment);
router.get("/:id", AdjustmentController.getAdjustmentById);
router.patch("/:id", validateRequest(adjustmentZodSchema), AdjustmentController.updateAdjustment);
router.delete("/:id", AdjustmentController.deleteAdjustment);

export const AdjustmentRoutes = router;
