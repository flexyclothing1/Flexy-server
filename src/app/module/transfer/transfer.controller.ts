import { Request, Response } from "express";
import { catchAsync } from "../../shared/catchAsync";
import { sendResponse } from "../../shared/sendResponse";
import { IQueryParams } from "../../interfaces/query.interface";
import { TransferService } from "./transfer.service";

const ok = <T>(res: Response, message: string, data: T, httpStatusCode = 200) =>
  sendResponse(res, { httpStatusCode, success: true, message, data });

const createTransfer = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Transfer created successfully", await TransferService.createTransfer(req.body, req.user.userId), 201);
});

const getTransfers = catchAsync(async (req: Request, res: Response) => {
  const result = await TransferService.getTransfers(req.query as IQueryParams);
  sendResponse(res, {
    httpStatusCode: 200,
    success: true,
    message: "Transfers retrieved successfully",
    data: result.data,
    meta: result.meta,
  });
});

const getTransferById = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Transfer retrieved successfully", await TransferService.getTransferById(req.params.id as string));
});

const updateTransfer = catchAsync(async (req: Request, res: Response) => {
  const result = await TransferService.updateTransfer(req.params.id as string, req.body, req.user.userId);
  ok(res, "Transfer updated successfully", result);
});

const updateTransferStatus = catchAsync(async (req: Request, res: Response) => {
  const result = await TransferService.updateTransferStatus(
    req.params.id as string,
    req.body.status,
    req.user.userId,
  );
  ok(res, `Transfer marked ${result.status.toLowerCase()}`, result);
});

const deleteTransfer = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Transfer deleted and its stock movements undone", await TransferService.deleteTransfer(req.params.id as string));
});

export const TransferController = {
  createTransfer,
  getTransfers,
  getTransferById,
  updateTransfer,
  updateTransferStatus,
  deleteTransfer,
};
