import { Request, Response } from "express";
import { catchAsync } from "../../shared/catchAsync";
import { sendResponse } from "../../shared/sendResponse";
import { IQueryParams } from "../../interfaces/query.interface";
import { WarehouseService } from "./warehouse.service";

const ok = <T>(res: Response, message: string, data: T, httpStatusCode = 200) =>
  sendResponse(res, { httpStatusCode, success: true, message, data });

const createWarehouse = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Warehouse created successfully", await WarehouseService.createWarehouse(req.body), 201);
});

const getWarehouses = catchAsync(async (req: Request, res: Response) => {
  const result = await WarehouseService.getWarehouses(req.query as IQueryParams);
  sendResponse(res, {
    httpStatusCode: 200,
    success: true,
    message: "Warehouses retrieved successfully",
    data: result.data,
    meta: result.meta,
  });
});

const getWarehouseOptions = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Warehouses retrieved successfully", await WarehouseService.getWarehouseOptions());
});

const getWarehouseById = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Warehouse retrieved successfully", await WarehouseService.getWarehouseById(req.params.id as string));
});

const getWarehouseStock = catchAsync(async (req: Request, res: Response) => {
  const result = await WarehouseService.getWarehouseStock(req.params.id as string, req.query as IQueryParams);
  res.status(200).json({
    success: true,
    message: "Warehouse stock retrieved successfully",
    data: result.data,
    meta: { ...result.meta, threshold: result.threshold },
  });
});

const getStockSummary = catchAsync(async (req: Request, res: Response) => {
  const warehouseId = (req.query.warehouseId as string | undefined) || undefined;
  ok(res, "Stock summary retrieved successfully", await WarehouseService.getStockSummary(warehouseId));
});

const getProductStock = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Product stock retrieved successfully", await WarehouseService.getProductStock(req.params.productId as string));
});

const searchWarehouseItems = catchAsync(async (req: Request, res: Response) => {
  const result = await WarehouseService.searchWarehouseItems(
    req.params.id as string,
    req.query.q as string | undefined,
    req.query.inStockOnly === "true",
  );
  ok(res, "Items retrieved successfully", result);
});

const getStockMovements = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Stock movements retrieved successfully", await WarehouseService.getStockMovements(req.query as IQueryParams));
});

const updateWarehouse = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Warehouse updated successfully", await WarehouseService.updateWarehouse(req.params.id as string, req.body));
});

const deleteWarehouse = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Warehouse deactivated successfully", await WarehouseService.deleteWarehouse(req.params.id as string));
});

const bulkDeleteWarehouses = catchAsync(async (req: Request, res: Response) => {
  const result = await WarehouseService.bulkDeleteWarehouses(req.body.ids);
  const skipped = result.skipped.length ? `, ${result.skipped.length} skipped` : "";
  ok(res, `${result.deactivated} warehouse(s) deactivated${skipped}`, result);
});

const importWarehouses = catchAsync(async (req: Request, res: Response) => {
  const result = await WarehouseService.importWarehouses(req.file);
  ok(res, `Import finished: ${result.created} created, ${result.updated} updated, ${result.failed} failed`, result);
});

export const WarehouseController = {
  createWarehouse,
  getWarehouses,
  getWarehouseOptions,
  getWarehouseById,
  getWarehouseStock,
  getStockSummary,
  getProductStock,
  searchWarehouseItems,
  getStockMovements,
  updateWarehouse,
  deleteWarehouse,
  bulkDeleteWarehouses,
  importWarehouses,
};
