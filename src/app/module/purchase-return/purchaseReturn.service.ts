import status from "http-status";
import z from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { RefundMode, StockMoveType, TxDirection, VatType } from "../../../generated/prisma/enums";
import AppError from "../../errorHelpers/AppError";
import { IQueryParams } from "../../interfaces/query.interface";
import { IRequestUser } from "../../interfaces/requestUser";
import { dateRange, scopeWhere } from "../../lib/erp";
import { zBusinessDate, zMoney, zOptionalText, zRate } from "../../lib/erpZod";
import {
  assertActiveWarehouses,
  assertNoDuplicateLines,
  assertStockKeys,
  moveStock,
  nextReference,
  parseBusinessDate,
  reverseStock,
  Tx,
} from "../../lib/inventory";
import { assertActiveAccount, getDefaultAccountId, postTransaction, reverseTransactions } from "../../lib/ledger";
import { prisma } from "../../lib/prisma";
import { calcDocument, calcLine, withTaxMethods } from "../../lib/purchaseCalc";
import { sendEmail } from "../../utils/email";
import { QueryBuilder } from "../../utils/QueryBuilder";

const SOURCE = "purchase-return";

export const purchaseReturnZodSchema = z.object({
  date: zBusinessDate,
  purchaseId: z.string().uuid("Invalid purchase").optional().nullable(),
  supplierId: z.string().uuid("Invalid supplier").optional().nullable(),
  warehouseId: z.string().uuid("Choose a warehouse"),
  refundMode: z.enum(RefundMode).default(RefundMode.CASH),
  // CASH: receives the refund (default account when empty)
  accountId: z.string().uuid("Invalid account").optional().nullable(),
  orderTaxRate: zRate.default(0),
  returnNote: zOptionalText(1000),
  staffNote: zOptionalText(1000),
  items: z
    .array(
      z.object({
        productId: z.string().uuid("Invalid product"),
        variantId: z.string().uuid("Invalid variant").nullable().optional(),
        qty: z.coerce.number().int("Quantity must be a whole number").positive("Quantity must be above 0").max(1_000_000),
        unitCost: zMoney,
        discount: zMoney.default(0),
        taxRate: zRate.default(0),
        taxMethod: z.enum(VatType).optional().nullable(),
      }),
    )
    .min(1, "Add at least one product")
    .max(300),
});

type TPurchaseReturnPayload = z.infer<typeof purchaseReturnZodSchema>;

const compute = async (tx: Tx, payload: TPurchaseReturnPayload) => {
  const items = (await withTaxMethods(tx, payload.items)).map(calcLine);
  const { shippingCost: _s, orderDiscount: _d, ...totals } = calcDocument(items, { orderTaxRate: payload.orderTaxRate });
  return { items, totals };
};

// Returns the purchase's supplier when only the purchase was given
const validate = async (tx: Tx, payload: TPurchaseReturnPayload) => {
  assertNoDuplicateLines(payload.items);
  await assertActiveWarehouses(tx, [payload.warehouseId]);
  await assertStockKeys(tx, payload.items);

  let supplierId = payload.supplierId || null;
  if (payload.purchaseId) {
    const purchase = await tx.purchase.findUnique({ where: { id: payload.purchaseId }, select: { supplierId: true } });
    if (!purchase) throw new AppError(status.BAD_REQUEST, "The selected purchase no longer exists");
    if (supplierId && purchase.supplierId && purchase.supplierId !== supplierId) {
      throw new AppError(status.BAD_REQUEST, "The purchase belongs to a different supplier");
    }
    supplierId = supplierId ?? purchase.supplierId;
  }
  if (supplierId && !(await tx.supplier.findUnique({ where: { id: supplierId }, select: { id: true } }))) {
    throw new AppError(status.BAD_REQUEST, "The selected supplier no longer exists");
  }
  if (payload.refundMode === RefundMode.ADJUST_DUE && !supplierId) {
    throw new AppError(status.BAD_REQUEST, "Choose a supplier to adjust the return against their due");
  }

  let accountId: string | null = null;
  if (payload.refundMode === RefundMode.CASH) {
    accountId = payload.accountId || (await getDefaultAccountId(tx));
    if (!accountId) throw new AppError(status.BAD_REQUEST, "Create a money account first (Accounting > Accounts)");
    await assertActiveAccount(tx, accountId);
  }
  return { supplierId, accountId };
};

// Stock leaves the warehouse; a CASH refund is credited to the account
const write = async (
  tx: Tx,
  id: string,
  payload: TPurchaseReturnPayload,
  refs: { supplierId: string | null; accountId: string | null },
  userId: string,
) => {
  const { items, totals } = await compute(tx, payload);
  const ret = await tx.purchaseReturn.update({
    where: { id },
    data: {
      date: parseBusinessDate(payload.date),
      purchaseId: payload.purchaseId || null,
      supplierId: refs.supplierId,
      warehouseId: payload.warehouseId,
      refundMode: payload.refundMode,
      accountId: refs.accountId,
      returnNote: payload.returnNote,
      staffNote: payload.staffNote,
      ...totals,
      items: { deleteMany: {}, create: items },
    },
    include: { items: true },
  });

  for (const item of ret.items) {
    await moveStock(tx, {
      productId: item.productId,
      variantId: item.variantId,
      warehouseId: ret.warehouseId,
      qty: -item.qty,
      type: StockMoveType.PURCHASE_RETURN,
      unitCost: item.netUnitCost,
      sourceType: SOURCE,
      sourceId: ret.id,
      sourceItemId: item.id,
      date: ret.date,
      userId,
    });
  }

  if (ret.refundMode === RefundMode.CASH && ret.accountId) {
    await postTransaction(tx, {
      accountId: ret.accountId,
      direction: TxDirection.CREDIT,
      amount: ret.grandTotal,
      date: ret.date,
      sourceType: "PURCHASE_RETURN",
      sourceId: ret.id,
      reference: ret.referenceNo,
      note: `Refund for purchase return ${ret.referenceNo}`,
      userId,
    });
  }
  return ret;
};

const include = {
  supplier: { select: { id: true, name: true, companyName: true, email: true } },
  warehouse: { select: { id: true, name: true } },
  account: { select: { id: true, name: true, accountNo: true } },
  purchase: { select: { id: true, referenceNo: true } },
  createdBy: { select: { id: true, name: true } },
};

const detailInclude = {
  ...include,
  items: {
    include: {
      product: { select: { id: true, name: true, sku: true, images: true } },
      variant: { select: { id: true, combination: true, sku: true } },
    },
  },
};

// Non-blocking: a failed email never undoes the save
const emailSupplier = async (id: string) => {
  try {
    const ret = await prisma.purchaseReturn.findUnique({ where: { id }, include: detailInclude });
    if (!ret?.supplier?.email) return undefined;
    await sendEmail({
      to: ret.supplier.email,
      subject: `Return details ${ret.referenceNo}`,
      templateName: "purchaseReturn",
      templateData: {
        name: ret.supplier.name,
        referenceNo: ret.referenceNo,
        date: ret.date.toISOString().slice(0, 10),
        items: ret.items.map((i) => ({
          name: i.variant ? `${i.product.name} (${i.variant.combination})` : i.product.name,
          qty: i.qty,
          unitCost: i.unitCost.toFixed(2),
          total: i.total.toFixed(2),
        })),
        totalTax: ret.totalTax.toFixed(2),
        orderTax: ret.orderTax.toFixed(2),
        grandTotal: ret.grandTotal.toFixed(2),
        returnNote: ret.returnNote,
      },
    });
    return undefined;
  } catch {
    return "Return saved, but the email to the supplier could not be sent.";
  }
};

const withUndoContext = async <T>(action: string, fn: () => Promise<T>) => {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof AppError && error.statusCode === status.BAD_REQUEST && error.message.startsWith("Not enough")) {
      throw new AppError(status.BAD_REQUEST, `Can't ${action} this return. ${error.message}`);
    }
    throw error;
  }
};

const createReturn = async (payload: TPurchaseReturnPayload, userId: string) => {
  const ret = await withUndoContext("save", () =>
    prisma.$transaction(
      async (tx) => {
        const refs = await validate(tx, payload);
        const { totals } = await compute(tx, payload);
        const created = await tx.purchaseReturn.create({
          data: {
            referenceNo: await nextReference(tx, "prr"),
            date: parseBusinessDate(payload.date),
            warehouseId: payload.warehouseId,
            createdById: userId,
            ...totals,
          },
        });
        return write(tx, created.id, payload, refs, userId);
      },
      { timeout: 30_000 },
    ),
  );
  const warning = await emailSupplier(ret.id);
  return { purchaseReturn: ret, warning };
};

const unapply = async (tx: Tx, id: string) => {
  await reverseStock(tx, SOURCE, id, { allowNegative: true });
  await reverseTransactions(tx, "PURCHASE_RETURN", id);
};

const updateReturn = (id: string, payload: TPurchaseReturnPayload, userId: string) =>
  withUndoContext("change", () =>
    prisma.$transaction(
      async (tx) => {
        if (!(await tx.purchaseReturn.findUnique({ where: { id }, select: { id: true } }))) {
          throw new AppError(status.NOT_FOUND, "Purchase return not found");
        }
        const refs = await validate(tx, payload);
        await unapply(tx, id);
        return write(tx, id, payload, refs, userId);
      },
      { timeout: 30_000 },
    ),
  );

const deleteReturn = (id: string) =>
  prisma.$transaction(async (tx) => {
    const ret = await tx.purchaseReturn.findUnique({ where: { id }, select: { id: true, referenceNo: true } });
    if (!ret) throw new AppError(status.NOT_FOUND, "Purchase return not found");
    await unapply(tx, id);
    await tx.purchaseReturn.delete({ where: { id } });
    return ret;
  });

// ?from&to, ?warehouseId, ?supplierId, ?refundMode, ?searchTerm
const getReturns = async (queryParams: IQueryParams, user?: IRequestUser) => {
  const { from, to, warehouseId, supplierId, refundMode, ...params } = queryParams;
  const range = dateRange(from, to);
  const where: Prisma.PurchaseReturnWhereInput = {
    ...(range && { date: range }),
    ...(warehouseId && { warehouseId }),
    ...(supplierId && { supplierId }),
    ...(refundMode && { refundMode: refundMode as RefundMode }),
    ...(await scopeWhere(user)),
  };
  return new QueryBuilder(prisma.purchaseReturn, { sortBy: "date", ...params }, {
    searchableFields: ["referenceNo", "returnNote", "supplier.companyName"],
  })
    .search()
    .where(where)
    .include(include)
    .sort()
    .paginate()
    .execute();
};

const getReturnById = async (id: string) => {
  const ret = await prisma.purchaseReturn.findUnique({ where: { id }, include: detailInclude });
  if (!ret) throw new AppError(status.NOT_FOUND, "Purchase return not found");
  return ret;
};

export const PurchaseReturnService = { createReturn, updateReturn, deleteReturn, getReturns, getReturnById };
