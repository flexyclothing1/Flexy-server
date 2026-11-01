import { Request, Response } from "express";
import { catchAsync } from "../../shared/catchAsync";
import { sendResponse } from "../../shared/sendResponse";
import { IQueryParams } from "../../interfaces/query.interface";
import { StockCountService } from "./stockCount.service";

const ok = <T>(res: Response, message: string, data: T, httpStatusCode = 200) =>
  sendResponse(res, { httpStatusCode, success: true, message, data });

const createStockCount = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Stock count created. Download the sheet to start counting.", await StockCountService.createStockCount(req.body, req.user.userId), 201);
});

const getStockCounts = catchAsync(async (req: Request, res: Response) => {
  const result = await StockCountService.getStockCounts(req.query as IQueryParams);
  sendResponse(res, {
    httpStatusCode: 200,
    success: true,
    message: "Stock counts retrieved successfully",
    data: result.data,
    meta: result.meta,
  });
});

const getStockCountById = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Stock count retrieved successfully", await StockCountService.getStockCountById(req.params.id as string));
});

const getCountSheet = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Count sheet generated", await StockCountService.getCountSheet(req.params.id as string));
});

const finalizeStockCount = catchAsync(async (req: Request, res: Response) => {
  const result = await StockCountService.finalizeStockCount(req.params.id as string, req.file);
  const message = result.rows.length
    ? `${result.rows.length} item(s) differ from the expected stock`
    : "Everything matches. The count is settled.";
  ok(res, message, result);
});

const getDifferences = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Differences retrieved successfully", await StockCountService.getDifferences(req.params.id as string));
});

const deleteStockCount = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Stock count deleted", await StockCountService.deleteStockCount(req.params.id as string));
});

export const StockCountController = {
  createStockCount,
  getStockCounts,
  getStockCountById,
  getCountSheet,
  finalizeStockCount,
  getDifferences,
  deleteStockCount,
};
