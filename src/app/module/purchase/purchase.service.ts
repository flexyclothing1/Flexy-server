import status from "http-status";
import { Prisma } from "../../../generated/prisma/client";
import {
  ProductStatus,
  PurchasePaymentStatus,
  PurchaseStatus,
  StockMoveType,
  TxDirection,
} from "../../../generated/prisma/enums";
import AppError from "../../errorHelpers/AppError";
import { IQueryParams } from "../../interfaces/query.interface";
import { IRequestUser } from "../../interfaces/requestUser";
import { D, dateRange, scopeWhere } from "../../lib/erp";
import {
  assertActiveWarehouses,
  assertNoDuplicateLines,
  assertStockKeys,
  moveStock,
  nextReference,
  parseBusinessDate,
  reverseStock,
  Tx,
  variantKeyOf,
} from "../../lib/inventory";
import { assertActiveAccount, getDefaultAccountId, postTransaction, reverseTransactions } from "../../lib/ledger";
import { prisma } from "../../lib/prisma";
import { calcDocument, calcLine, withTaxMethods } from "../../lib/purchaseCalc";
import { QueryBuilder } from "../../utils/QueryBuilder";
import { TPurchasePayload, TPurchasePaymentPayload } from "./purchase.validation";

const SOURCE = "purchase";
const TX_OPTIONS = { timeout: 30_000 };

export const paymentStatusOf = (paid: Prisma.Decimal, grandTotal: Prisma.Decimal) =>
  paid.lte(0)
    ? PurchasePaymentStatus.DUE
    : paid.lt(grandTotal)
      ? PurchasePaymentStatus.PARTIAL
      : PurchasePaymentStatus.PAID;

// What enters stock per status: RECEIVED the full qty, PARTIAL the received
// qty, ORDERED / PENDING nothing
const receivedFor = (purchaseStatus: PurchaseStatus, qty: number, received?: number) => {
  if (purchaseStatus === PurchaseStatus.RECEIVED) return qty;
  if (purchaseStatus === PurchaseStatus.PARTIAL) {
    const value = received ?? 0;
    if (value > qty) throw new AppError(status.BAD_REQUEST, "Received quantity cannot be more than the ordered quantity");
    return value;
  }
  return 0;
};

const computePurchase = async (tx: Tx, payload: TPurchasePayload) => {
  const lines = await withTaxMethods(tx, payload.items);
  const items = lines.map((line) => ({
    ...calcLine(line),
    received: receivedFor(payload.status, line.qty, line.received),
    expireDate: line.expireDate ? parseBusinessDate(line.expireDate) : null,
  }));
  const totals = calcDocument(items, payload);
  return { items, totals: { ...totals, totalReceived: items.reduce((s, i) => s + i.received, 0) } };
};

const validate = async (tx: Tx, payload: TPurchasePayload) => {
  assertNoDuplicateLines(payload.items);
  await assertActiveWarehouses(tx, [payload.warehouseId]);
  await assertStockKeys(tx, payload.items);
  if (payload.supplierId) {
    const supplier = await tx.supplier.findUnique({ where: { id: payload.supplierId }, select: { isActive: true } });
    if (!supplier) throw new AppError(status.BAD_REQUEST, "The selected supplier no longer exists");
    if (!supplier.isActive) throw new AppError(status.BAD_REQUEST, "The selected supplier is inactive");
  }
};

// Received pieces enter the purchase warehouse at their net unit cost; the
// product (or variant) cost is updated to the latest purchase cost
const applyPurchaseStock = async (
  tx: Tx,
  purchase: { id: string; date: Date; warehouseId: string },
  items: { id: string; productId: string; variantId: string | null; received: number; netUnitCost: Prisma.Decimal }[],
  userId: string | null,
) => {
  for (const item of items) {
    if (item.received <= 0) continue;
    await moveStock(tx, {
      productId: item.productId,
      variantId: item.variantId,
      warehouseId: purchase.warehouseId,
      qty: item.received,
      type: StockMoveType.PURCHASE,
      unitCost: item.netUnitCost,
      sourceType: SOURCE,
      sourceId: purchase.id,
      sourceItemId: item.id,
      date: purchase.date,
      userId,
    });
    const cost = Number(item.netUnitCost);
    if (item.variantId) {
      await tx.productVariant.updateMany({ where: { id: item.variantId }, data: { purchasePrice: cost } });
    } else {
      await tx.product.update({ where: { id: item.productId }, data: { purchasePrice: cost } });
    }
  }
};

// Saves header + lines, moves the stock and refreshes the payment status
const writePurchase = async (tx: Tx, id: string, payload: TPurchasePayload, userId: string | null) => {
  const { items, totals } = await computePurchase(tx, payload);
  const current = await tx.purchase.findUniqueOrThrow({ where: { id }, select: { paidAmount: true } });
  if (current.paidAmount.gt(totals.grandTotal)) {
    throw new AppError(
      status.BAD_REQUEST,
      `Payments (${current.paidAmount}) are more than the new grand total (${totals.grandTotal}). Delete a payment first.`,
    );
  }

  const purchase = await tx.purchase.update({
    where: { id },
    data: {
      date: parseBusinessDate(payload.date),
      supplierId: payload.supplierId || null,
      warehouseId: payload.warehouseId,
      status: payload.status,
      note: payload.note,
      ...totals,
      paymentStatus: paymentStatusOf(current.paidAmount, totals.grandTotal),
      items: { deleteMany: {}, create: items },
    },
    include: { items: true },
  });
  await applyPurchaseStock(tx, purchase, purchase.items, userId);
  return purchase;
};

// Undoing received stock fails when it has already been sold or moved
const withUndoContext = async <T>(action: string, fn: () => Promise<T>) => {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof AppError && error.statusCode === status.BAD_REQUEST && error.message.startsWith("Not enough")) {
      throw new AppError(status.BAD_REQUEST, `Can't ${action} this purchase. ${error.message}`);
    }
    throw error;
  }
};

// ── Create / update / delete ─────────────────────────────────────────

const createPurchase = (payload: TPurchasePayload, userId: string) =>
  prisma.$transaction(async (tx) => {
    await validate(tx, payload);
    const { totals } = await computePurchase(tx, payload);
    const purchase = await tx.purchase.create({
      data: {
        referenceNo: await nextReference(tx, "pr"),
        date: parseBusinessDate(payload.date),
        supplierId: payload.supplierId || null,
        warehouseId: payload.warehouseId,
        status: payload.status,
        note: payload.note,
        createdById: userId,
        ...totals,
      },
    });
    return writePurchase(tx, purchase.id, payload, userId);
  }, TX_OPTIONS);

// Edit = undo the old stock, then save and apply the new lines
const updatePurchase = (id: string, payload: TPurchasePayload, userId: string) =>
  withUndoContext("change", () =>
    prisma.$transaction(async (tx) => {
      const existing = await tx.purchase.findUnique({ where: { id }, select: { id: true } });
      if (!existing) throw new AppError(status.NOT_FOUND, "Purchase not found");
      await validate(tx, payload);
      await reverseStock(tx, SOURCE, id);
      return writePurchase(tx, id, payload, userId);
    }, TX_OPTIONS),
  );

// Undoes the stock and every payment, then deletes the purchase
const deletePurchase = (id: string) =>
  withUndoContext("delete", () =>
    prisma.$transaction(async (tx) => {
      const purchase = await tx.purchase.findUnique({ where: { id }, include: { payments: { select: { id: true } } } });
      if (!purchase) throw new AppError(status.NOT_FOUND, "Purchase not found");
      await reverseStock(tx, SOURCE, id);
      for (const payment of purchase.payments) await reverseTransactions(tx, "PURCHASE_PAYMENT", payment.id);
      await tx.purchase.delete({ where: { id } });
      return { id, referenceNo: purchase.referenceNo };
    }, TX_OPTIONS),
  );

// ── Payments ─────────────────────────────────────────────────────────

const paymentInclude = {
  account: { select: { id: true, name: true, accountNo: true } },
  createdBy: { select: { id: true, name: true } },
};

const postPayment = (
  tx: Tx,
  payment: { id: string; reference: string; accountId: string; amount: Prisma.Decimal; date: Date },
  purchaseRef: string,
  userId: string,
) =>
  postTransaction(tx, {
    accountId: payment.accountId,
    direction: TxDirection.DEBIT,
    amount: payment.amount,
    date: payment.date,
    sourceType: "PURCHASE_PAYMENT",
    sourceId: payment.id,
    reference: payment.reference,
    note: `Payment for ${purchaseRef}`,
    userId,
  });

const refreshPaid = async (tx: Tx, purchaseId: string) => {
  const purchase = await tx.purchase.findUniqueOrThrow({ where: { id: purchaseId } });
  const sum = await tx.payment.aggregate({ where: { purchaseId }, _sum: { amount: true } });
  const paidAmount = D(sum._sum.amount);
  return tx.purchase.update({
    where: { id: purchaseId },
    data: { paidAmount, paymentStatus: paymentStatusOf(paidAmount, purchase.grandTotal) },
  });
};

const lockPurchase = (tx: Tx, purchaseId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`purchase:${purchaseId}`}))`;

const resolveAccount = async (tx: Tx, accountId?: string | null) => {
  const id = accountId || (await getDefaultAccountId(tx));
  if (!id) throw new AppError(status.BAD_REQUEST, "Create a money account first (Accounting > Accounts)");
  await assertActiveAccount(tx, id);
  return id;
};

const addPayment = (purchaseId: string, payload: TPurchasePaymentPayload, userId: string) =>
  prisma.$transaction(async (tx) => {
    await lockPurchase(tx, purchaseId);
    const purchase = await tx.purchase.findUnique({ where: { id: purchaseId } });
    if (!purchase) throw new AppError(status.NOT_FOUND, "Purchase not found");

    // Overpay guard: amount <= grand total - paid
    const due = purchase.grandTotal.minus(purchase.paidAmount);
    const amount = D(payload.amount).toDecimalPlaces(2);
    if (amount.gt(due)) throw new AppError(status.BAD_REQUEST, `Amount is more than the due (${due})`);

    const accountId = await resolveAccount(tx, payload.accountId);
    const payment = await tx.payment.create({
      data: {
        reference: await nextReference(tx, "ppr"),
        date: parseBusinessDate(payload.date),
        purchaseId,
        accountId,
        amount,
        change: payload.payingAmount !== undefined ? Prisma.Decimal.max(D(payload.payingAmount).minus(amount), 0) : 0,
        method: payload.method,
        chequeNo: payload.chequeNo,
        note: payload.note,
        createdById: userId,
      },
    });
    await postPayment(tx, payment, purchase.referenceNo, userId);
    await refreshPaid(tx, purchaseId);
    return tx.payment.findUniqueOrThrow({ where: { id: payment.id }, include: paymentInclude });
  });

const findPurchasePayment = async (tx: Tx, paymentId: string) => {
  const payment = await tx.payment.findUnique({ where: { id: paymentId }, include: { purchase: true } });
  if (!payment || !payment.purchase) throw new AppError(status.NOT_FOUND, "Purchase payment not found");
  return payment as typeof payment & { purchase: NonNullable<typeof payment.purchase> };
};

// Edit = undo the old amount and posting, then apply the new values (the account may change)
const updatePayment = (paymentId: string, payload: TPurchasePaymentPayload, userId: string) =>
  prisma.$transaction(async (tx) => {
    const existing = await findPurchasePayment(tx, paymentId);
    await lockPurchase(tx, existing.purchase.id);

    const due = existing.purchase.grandTotal.minus(existing.purchase.paidAmount).plus(existing.amount);
    const amount = D(payload.amount).toDecimalPlaces(2);
    if (amount.gt(due)) throw new AppError(status.BAD_REQUEST, `Amount is more than the due (${due})`);

    await reverseTransactions(tx, "PURCHASE_PAYMENT", paymentId);
    const accountId = await resolveAccount(tx, payload.accountId ?? existing.accountId);
    const payment = await tx.payment.update({
      where: { id: paymentId },
      data: {
        date: parseBusinessDate(payload.date),
        accountId,
        amount,
        change: payload.payingAmount !== undefined ? Prisma.Decimal.max(D(payload.payingAmount).minus(amount), 0) : 0,
        method: payload.method,
        chequeNo: payload.chequeNo,
        note: payload.note,
      },
    });
    await postPayment(tx, payment, existing.purchase.referenceNo, userId);
    await refreshPaid(tx, existing.purchase.id);
    return tx.payment.findUniqueOrThrow({ where: { id: paymentId }, include: paymentInclude });
  });

const deletePayment = (paymentId: string) =>
  prisma.$transaction(async (tx) => {
    const existing = await findPurchasePayment(tx, paymentId);
    await lockPurchase(tx, existing.purchase.id);
    await reverseTransactions(tx, "PURCHASE_PAYMENT", paymentId);
    await tx.payment.delete({ where: { id: paymentId } });
    await refreshPaid(tx, existing.purchase.id);
    return { id: paymentId, reference: existing.reference };
  });

const getPayments = (purchaseId: string) =>
  prisma.payment.findMany({ where: { purchaseId }, include: paymentInclude, orderBy: { date: "asc" } });

// ── Read ─────────────────────────────────────────────────────────────

const listInclude = {
  supplier: { select: { id: true, name: true, companyName: true } },
  warehouse: { select: { id: true, name: true } },
  createdBy: { select: { id: true, name: true } },
};

// ?from&to, ?warehouseId, ?supplierId, ?status, ?paymentStatus, ?searchTerm
const getPurchases = async (queryParams: IQueryParams, user?: IRequestUser) => {
  const { from, to, warehouseId, supplierId, status: statusFilter, paymentStatus, ...params } = queryParams;
  const range = dateRange(from, to);
  const where: Prisma.PurchaseWhereInput = {
    ...(range && { date: range }),
    ...(warehouseId && { warehouseId }),
    ...(supplierId && { supplierId }),
    ...(statusFilter && { status: statusFilter as PurchaseStatus }),
    ...(paymentStatus && { paymentStatus: paymentStatus as PurchasePaymentStatus }),
    ...(await scopeWhere(user)),
  };

  return new QueryBuilder(prisma.purchase, { sortBy: "date", ...params }, {
    searchableFields: ["referenceNo", "note", "supplier.companyName", "supplier.name"],
  })
    .search()
    .where(where)
    .include(listInclude)
    .sort()
    .paginate()
    .execute();
};

const getPurchaseById = async (id: string) => {
  const purchase = await prisma.purchase.findUnique({
    where: { id },
    include: {
      ...listInclude,
      supplier: true,
      items: {
        include: {
          product: { select: { id: true, name: true, sku: true, images: true } },
          variant: { select: { id: true, combination: true, sku: true } },
        },
      },
      payments: { include: paymentInclude, orderBy: { date: "asc" } },
      returns: { select: { id: true, referenceNo: true, date: true, grandTotal: true, refundMode: true } },
    },
  });
  if (!purchase) throw new AppError(status.NOT_FOUND, "Purchase not found");
  return purchase;
};

// Product picker for purchase / return forms: every product (variants as
// their own rows) with the cost, VAT settings and the stock in `warehouseId`
const searchProducts = async (q?: string, warehouseId?: string) => {
  const term = q?.trim();
  const products = await prisma.product.findMany({
    where: {
      status: { not: ProductStatus.DELETED },
      ...(term && {
        OR: [
          { name: { contains: term, mode: "insensitive" } },
          { sku: { contains: term, mode: "insensitive" } },
          { variants: { some: { sku: { contains: term, mode: "insensitive" } } } },
        ],
      }),
    },
    select: {
      id: true,
      name: true,
      sku: true,
      type: true,
      images: true,
      purchasePrice: true,
      vatType: true,
      vatPercentage: true,
      variants: { select: { id: true, combination: true, sku: true, purchasePrice: true } },
      warehouseStocks: warehouseId
        ? { where: { warehouseId }, select: { variantKey: true, qty: true } }
        : { select: { variantKey: true, qty: true } },
    },
    orderBy: { name: "asc" },
    take: 20,
  });

  return products.flatMap((p) => {
    const qtyOf = (variantId: string | null) =>
      p.warehouseStocks.filter((s) => s.variantKey === variantKeyOf(variantId)).reduce((sum, s) => sum + s.qty, 0);
    const base = {
      productId: p.id,
      name: p.name,
      image: p.images[0] ?? null,
      taxMethod: p.vatType,
      taxRate: p.vatPercentage,
    };
    return p.type === "VARIABLE"
      ? p.variants.map((v) => ({
          ...base,
          variantId: v.id as string | null,
          combination: v.combination as string | null,
          code: v.sku ?? null,
          cost: v.purchasePrice,
          qty: qtyOf(v.id),
        }))
      : [{ ...base, variantId: null, combination: null, code: p.sku, cost: p.purchasePrice, qty: qtyOf(null) }];
  });
};

export const PurchaseService = {
  createPurchase,
  updatePurchase,
  deletePurchase,
  addPayment,
  updatePayment,
  deletePayment,
  getPayments,
  getPurchases,
  getPurchaseById,
  searchProducts,
};
