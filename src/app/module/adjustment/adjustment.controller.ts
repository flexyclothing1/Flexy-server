import { Request, Response } from "express";
import { catchAsync } from "../../shared/catchAsync";
import { sendResponse } from "../../shared/sendResponse";
import { IQueryParams } from "../../interfaces/query.interface";
import { AdjustmentService } from "./adjustment.service";

const ok = <T>(res: Response, message: string, data: T, httpStatusCode = 200) =>
  sendResponse(res, { httpStatusCode, success: true, message, data });

const createAdjustment = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Adjustment saved and stock updated", await AdjustmentService.createAdjustment(req.body, req.user.userId), 201);
});

const getAdjustments = catchAsync(async (req: Request, res: Response) => {
  const result = await AdjustmentService.getAdjustments(req.query as IQueryParams);
  sendResponse(res, {
    httpStatusCode: 200,
    success: true,
    message: "Adjustments retrieved successfully",
    data: result.data,
    meta: result.meta,
  });
});

const getAdjustmentById = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Adjustment retrieved successfully", await AdjustmentService.getAdjustmentById(req.params.id as string));
});

const updateAdjustment = catchAsync(async (req: Request, res: Response) => {
  const result = await AdjustmentService.updateAdjustment(req.params.id as string, req.body, req.user.userId);
  ok(res, "Adjustment updated and stock recalculated", result);
});

const deleteAdjustment = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Adjustment deleted and its stock movements undone", await AdjustmentService.deleteAdjustment(req.params.id as string));
});

export const AdjustmentController = {
  createAdjustment,
  getAdjustments,
  getAdjustmentById,
  updateAdjustment,
  deleteAdjustment,
};
