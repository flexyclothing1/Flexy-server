import { Request, Response } from "express";
import { catchAsync } from "./catchAsync";
import { sendResponse } from "./sendResponse";

export const ok = <T>(res: Response, message: string, data: T, httpStatusCode = 200) =>
  sendResponse(res, { httpStatusCode, success: true, message, data });

// For services that return { data, meta } from QueryBuilder
export const okPage = <T>(res: Response, message: string, result: { data: T; meta?: unknown }) =>
  sendResponse(res, {
    httpStatusCode: 200,
    success: true,
    message,
    data: result.data,
    meta: result.meta as never,
  });

// handler(message, fn): a controller that sends fn's result with a message
export const handle = <T>(message: string, fn: (req: Request) => Promise<T>, httpStatusCode = 200) =>
  catchAsync(async (req: Request, res: Response) => {
    ok(res, message, await fn(req), httpStatusCode);
  });

export const handlePage = <T>(message: string, fn: (req: Request) => Promise<{ data: T; meta?: unknown }>) =>
  catchAsync(async (req: Request, res: Response) => {
    okPage(res, message, await fn(req));
  });
