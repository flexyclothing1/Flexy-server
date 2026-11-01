import { Router } from "express";
import { Role } from "../../../generated/prisma/enums";
import { checkAuth } from "../../middleware/checkAuth";
import { validateRequest } from "../../middleware/validateRequest";
import { csvUpload } from "../../config/csvUpload.config";
import { WarehouseController } from "./warehouse.controller";
import {
  bulkDeleteWarehouseZodSchema,
  createWarehouseZodSchema,
  updateWarehouseZodSchema,
} from "./warehouse.validation";

const router = Router();

// Staff permissions are enforced per path/method in staffPermissions.ts
router.use(checkAuth(Role.ADMIN, Role.SUPER_ADMIN));

// Static paths before "/:id"
router.get("/options", WarehouseController.getWarehouseOptions);
router.get("/summary", WarehouseController.getStockSummary);
router.get("/movements", WarehouseController.getStockMovements);
router.get("/product-stock/:productId", WarehouseController.getProductStock);
router.post(
  "/bulk-delete",
  validateRequest(bulkDeleteWarehouseZodSchema),
  WarehouseController.bulkDeleteWarehouses,
);
router.post("/import", csvUpload.single("file"), WarehouseController.importWarehouses);

router.get("/", WarehouseController.getWarehouses);
router.post("/", validateRequest(createWarehouseZodSchema), WarehouseController.createWarehouse);

router.get("/:id/stock", WarehouseController.getWarehouseStock);
router.get("/:id/items", WarehouseController.searchWarehouseItems);
router.get("/:id", WarehouseController.getWarehouseById);
router.patch("/:id", validateRequest(updateWarehouseZodSchema), WarehouseController.updateWarehouse);
router.delete("/:id", WarehouseController.deleteWarehouse);

export const WarehouseRoutes = router;
