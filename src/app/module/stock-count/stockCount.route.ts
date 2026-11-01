import { Router } from "express";
import z from "zod";
import { Role, StockCountType } from "../../../generated/prisma/enums";
import { checkAuth } from "../../middleware/checkAuth";
import { validateRequest } from "../../middleware/validateRequest";
import { csvUpload } from "../../config/csvUpload.config";
import { StockCountController } from "./stockCount.controller";

const createStockCountZodSchema = z.object({
  warehouseId: z.string().uuid("Choose a warehouse"),
  type: z.enum(StockCountType),
  categoryIds: z.array(z.string().uuid()).max(100).optional(),
  brandIds: z.array(z.string().uuid()).max(100).optional(),
  note: z.string().trim().max(1000).optional().nullable(),
});

const router = Router();

// Staff permissions are enforced per path/method in staffPermissions.ts
router.use(checkAuth(Role.ADMIN, Role.SUPER_ADMIN));

router.get("/", StockCountController.getStockCounts);
router.post("/", validateRequest(createStockCountZodSchema), StockCountController.createStockCount);
router.get("/:id", StockCountController.getStockCountById);
router.get("/:id/sheet", StockCountController.getCountSheet);
router.get("/:id/differences", StockCountController.getDifferences);
router.post("/:id/finalize", csvUpload.single("file"), StockCountController.finalizeStockCount);
router.delete("/:id", StockCountController.deleteStockCount);

export const StockCountRoutes = router;
