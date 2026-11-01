import { Router } from "express";
import { Role } from "../../../generated/prisma/enums";
import { checkAuth } from "../../middleware/checkAuth";
import { validateRequest } from "../../middleware/validateRequest";
import { multerUpload } from "../../config/multer.config";
import { csvUpload } from "../../config/csvUpload.config";
import { SupplierController } from "./supplier.controller";
import {
  bulkDeleteSupplierZodSchema,
  createSupplierZodSchema,
  updateSupplierZodSchema,
} from "./supplier.validation";

const router = Router();

const imageUpload = multerUpload.single("image");

// Staff permissions are enforced per path/method in staffPermissions.ts
router.use(checkAuth(Role.ADMIN, Role.SUPER_ADMIN));

// Static paths before "/:id"
router.get("/search", SupplierController.searchSuppliers);
router.get("/export", SupplierController.exportSuppliers);
router.post(
  "/bulk-delete",
  validateRequest(bulkDeleteSupplierZodSchema),
  SupplierController.bulkDeleteSuppliers,
);
router.post("/import", csvUpload.single("file"), SupplierController.importSuppliers);

router.get("/", SupplierController.getSuppliers);
router.post(
  "/",
  imageUpload,
  validateRequest(createSupplierZodSchema),
  SupplierController.createSupplier,
);

router.get("/:id/ledger", SupplierController.getSupplierLedger);
router.get("/:id", SupplierController.getSupplierById);
router.patch(
  "/:id",
  imageUpload,
  validateRequest(updateSupplierZodSchema),
  SupplierController.updateSupplier,
);
router.delete("/:id", SupplierController.deleteSupplier);

export const SupplierRoutes = router;
