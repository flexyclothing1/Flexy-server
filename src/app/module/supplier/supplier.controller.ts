import { Request, Response } from "express";
import { catchAsync } from "../../shared/catchAsync";
import { sendResponse } from "../../shared/sendResponse";
import { IQueryParams } from "../../interfaces/query.interface";
import { SupplierService } from "./supplier.service";

const createSupplier = catchAsync(async (req: Request, res: Response) => {
  const { supplier, warning } = await SupplierService.createSupplier(
    req.body,
    req.file,
    req.user.userId,
  );
  sendResponse(res, {
    httpStatusCode: 201,
    success: true,
    message: warning ?? "Supplier created successfully",
    data: { ...supplier, warning },
  });
});

const getSuppliers = catchAsync(async (req: Request, res: Response) => {
  const result = await SupplierService.getSuppliers(req.query as IQueryParams);
  sendResponse(res, {
    httpStatusCode: 200,
    success: true,
    message: "Suppliers retrieved successfully",
    data: result.data,
    meta: result.meta,
  });
});

const exportSuppliers = catchAsync(async (req: Request, res: Response) => {
  const result = await SupplierService.exportSuppliers(req.query as IQueryParams);
  sendResponse(res, {
    httpStatusCode: 200,
    success: true,
    message: "Suppliers exported successfully",
    data: result,
  });
});

const searchSuppliers = catchAsync(async (req: Request, res: Response) => {
  const result = await SupplierService.searchSuppliers(req.query.q as string | undefined);
  sendResponse(res, {
    httpStatusCode: 200,
    success: true,
    message: "Suppliers retrieved successfully",
    data: result,
  });
});

const getSupplierById = catchAsync(async (req: Request, res: Response) => {
  const result = await SupplierService.getSupplierById(req.params.id as string);
  sendResponse(res, {
    httpStatusCode: 200,
    success: true,
    message: "Supplier retrieved successfully",
    data: result,
  });
});

const getSupplierLedger = catchAsync(async (req: Request, res: Response) => {
  const result = await SupplierService.getSupplierLedger(
    req.params.id as string,
    req.query.from as string | undefined,
    req.query.to as string | undefined,
  );
  sendResponse(res, {
    httpStatusCode: 200,
    success: true,
    message: "Supplier ledger retrieved successfully",
    data: result,
  });
});

const updateSupplier = catchAsync(async (req: Request, res: Response) => {
  const result = await SupplierService.updateSupplier(
    req.params.id as string,
    req.body,
    req.file,
  );
  sendResponse(res, {
    httpStatusCode: 200,
    success: true,
    message: "Supplier updated successfully",
    data: result,
  });
});

const deleteSupplier = catchAsync(async (req: Request, res: Response) => {
  const result = await SupplierService.deleteSupplier(req.params.id as string);
  sendResponse(res, {
    httpStatusCode: 200,
    success: true,
    message: "Supplier deactivated successfully",
    data: result,
  });
});

const bulkDeleteSuppliers = catchAsync(async (req: Request, res: Response) => {
  const result = await SupplierService.bulkDeleteSuppliers(req.body.ids);
  sendResponse(res, {
    httpStatusCode: 200,
    success: true,
    message: `${result.deactivated} supplier(s) deactivated`,
    data: result,
  });
});

const importSuppliers = catchAsync(async (req: Request, res: Response) => {
  const result = await SupplierService.importSuppliers(req.file, req.user.userId);
  sendResponse(res, {
    httpStatusCode: 200,
    success: true,
    message: `Import finished: ${result.created} created, ${result.updated} updated, ${result.failed} failed`,
    data: result,
  });
});

export const SupplierController = {
  createSupplier,
  getSuppliers,
  exportSuppliers,
  searchSuppliers,
  getSupplierById,
  getSupplierLedger,
  updateSupplier,
  deleteSupplier,
  bulkDeleteSuppliers,
  importSuppliers,
};
