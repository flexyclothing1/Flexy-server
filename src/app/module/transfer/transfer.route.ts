import { Router } from "express";
import { Role } from "../../../generated/prisma/enums";
import { checkAuth } from "../../middleware/checkAuth";
import { validateRequest } from "../../middleware/validateRequest";
import { TransferController } from "./transfer.controller";
import { transferStatusZodSchema, transferZodSchema } from "./transfer.validation";

const router = Router();

// Staff permissions are enforced per path/method in staffPermissions.ts
router.use(checkAuth(Role.ADMIN, Role.SUPER_ADMIN));

router.get("/", TransferController.getTransfers);
router.post("/", validateRequest(transferZodSchema), TransferController.createTransfer);
router.get("/:id", TransferController.getTransferById);
router.patch("/:id", validateRequest(transferZodSchema), TransferController.updateTransfer);
router.patch("/:id/status", validateRequest(transferStatusZodSchema), TransferController.updateTransferStatus);
router.delete("/:id", TransferController.deleteTransfer);

export const TransferRoutes = router;
