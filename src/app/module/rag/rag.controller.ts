import { Request, Response } from "express";
import { catchAsync } from "../../shared/catchAsync";
import { sendResponse } from "../../shared/sendResponse";
import status from "http-status";
import { RAGService } from "./rag.service";
import { ChatTurn } from "./llm.service";

// Earlier chat turns sent by the widget: keep the last few, trimmed, so a
// caller can't stuff the prompt
const MAX_TURNS = 8;
const MAX_TURN_CHARS = 1000;
const parseHistory = (raw: unknown): ChatTurn[] =>
  (Array.isArray(raw) ? raw : [])
    .filter(
      (t: any) =>
        t &&
        (t.role === "user" || t.role === "assistant") &&
        typeof t.content === "string" &&
        t.content.trim(),
    )
    .slice(-MAX_TURNS)
    .map((t: any) => ({ role: t.role, content: t.content.slice(0, MAX_TURN_CHARS) }));

const ragService = new RAGService();

const getStats = catchAsync(async (req: Request, res: Response) => {
  const result = await ragService.getStats();

  sendResponse(res, {
    success: true,
    httpStatusCode: status.OK,
    message: "RAG stats retrieved successfully",
    data: result,
  });
});

const ingestData = catchAsync(async (req: Request, res: Response) => {
  const result = await ragService.ingestData();

  sendResponse(res, {
    success: true,
    httpStatusCode: status.OK,
    message: "Data ingestion completed",
    data: result,
  });
});

const queryRag = catchAsync(async (req: Request, res: Response) => {
  const { query, limit, sourceType, history } = req.body;

  if (!query) {
    throw new Error("Query is required");
  }

  const result = await ragService.generateAnswer(
    query,
    limit ?? 6,
    sourceType,
    false,
    parseHistory(history),
  );

  sendResponse(res, {
    success: true,
    httpStatusCode: status.OK,
    message: "Answer generated successfully",
    data: result,
  });
});

export const RagController = {
  getStats,
  ingestData,
  queryRag,
};
