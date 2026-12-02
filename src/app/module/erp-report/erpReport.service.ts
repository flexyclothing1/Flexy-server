// ERP reports and the admin dashboard (blueprint Phase 6 + the reports of
// Phases 2-5). Read-only. Heavy aggregation runs in SQL; timestamps are
// grouped by business day (Bangladesh, UTC+6).
//
// Note on sales: an order's totalAmount is already net of processed returns
// (order-return lowers it), so "sale" figures here are net sales and sale
// returns are shown for information, not subtracted a second time.
import status from "http-status";
import { Prisma } from "../../../generated/prisma/client";
import { OrderStatus, ProductStatus, PurchasePaymentStatus, RefundMode, TxDirection } from "../../../generated/prisma/enums";
import AppError from "../../errorHelpers/AppError";
import { IRequestUser } from "../../interfaces/requestUser";
import { D, dateRange, monthRange, num, scopeWhere, todayBusinessDate } from "../../lib/erp";
import { parseBusinessDate } from "../../lib/inventory";
import { prisma } from "../../lib/prisma";

type Range = { gte?: Date; lt?: Date };
type Q = Record<string, string | undefined>;

const BD = Prisma.sql`interval '6 hours'`;
const NOT_CANCELLED = Prisma.sql`o."orderStatus" <> 'CANCELLED'`;

// SQL "AND col >= .. AND col < .." for an optional range
const rangeSql = (column: Prisma.Sql, range?: Range) =>
  Prisma.sql`${range?.gte ? Prisma.sql` AND ${column} >= ${range.gte}` : Prisma.empty}${
    range?.lt ? Prisma.sql` AND ${column} < ${range.lt}` : Prisma.empty
  }`;

const requireRange = (q: Q) => {
  const range = dateRange(q.from, q.to);
  if (!range) throw new AppError(status.BAD_REQUEST, "Choose a date range");
  return range;
};

const yearOf = (value?: string) => {
  const year = Number(value) || Number(todayBusinessDate().slice(0, 4));
  if (year < 2000 || year > 2100) throw new AppError(status.BAD_REQUEST, "Invalid year");
  return year;
};

// ── Dashboard (6.1) ──────────────────────────────────────────────────

const periodRange = (period?: string): Range => {
  const today = todayBusinessDate();
  const end = new Date(parseBusinessDate(today).getTime() + 86_400_000);
  switch (period) {
    case "today":
      return { gte: parseBusinessDate(today), lt: end };
    case "7d":
      return { gte: new Date(parseBusinessDate(today).getTime() - 6 * 86_400_000), lt: end };
    case "year":
      return { gte: parseBusinessDate(`${today.slice(0, 4)}-01-01`), lt: end };
    default:
      return monthRange(today.slice(0, 7));
  }
};

const monthLabel = (offset: number) => {
  const today = todayBusinessDate();
  const d = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 + offset, 1));
  return d.toISOString().slice(0, 7);
};

const getDashboard = async (q: Q, user?: IRequestUser) => {
  const range = periodRange(q.period);
  const scope = await scopeWhere(user);
  const warehouseId = q.warehouseId || undefined;
  const docWhere = { date: range, ...(warehouseId && { warehouseId }), ...scope };

  const [sale, saleReturn, purchase, purchaseReturn, expense, purchaseDue] = await Promise.all([
    prisma.order.aggregate({
      where: { createdAt: range, orderStatus: { not: OrderStatus.CANCELLED } },
      _sum: { totalAmount: true },
      _count: true,
    }),
    prisma.orderReturn.aggregate({ where: { createdAt: range }, _sum: { refundAmount: true } }),
    prisma.purchase.aggregate({ where: docWhere, _sum: { grandTotal: true } }),
    prisma.purchaseReturn.aggregate({ where: docWhere, _sum: { grandTotal: true } }),
    prisma.expense.aggregate({ where: docWhere, _sum: { amount: true } }),
    prisma.purchase.aggregate({
      where: { paymentStatus: { not: PurchasePaymentStatus.PAID }, ...(warehouseId && { warehouseId }), ...scope },
      _sum: { grandTotal: true, paidAmount: true },
    }),
  ]);

  const revenue = num(sale._sum.totalAmount);
  const purchaseTotal = num(purchase._sum.grandTotal);
  const purchaseReturnTotal = num(purchaseReturn._sum.grandTotal);

  // Cash flow, last 6 months, from the money ledger
  const sixMonthsAgo = parseBusinessDate(`${monthLabel(-5)}-01`);
  const flow = await prisma.$queryRaw<{ month: string; received: number; sent: number }[]>`
    SELECT to_char(t."date" + ${BD}, 'YYYY-MM') AS month,
      COALESCE(SUM(t."amount") FILTER (WHERE t."sourceType" IN ('SALE_PAYMENT', 'PURCHASE_RETURN')), 0)::float AS received,
      COALESCE(SUM(t."amount") FILTER (WHERE t."sourceType" IN ('PURCHASE_PAYMENT', 'SALE_RETURN', 'EXPENSE', 'PAYROLL')), 0)::float AS sent
    FROM "account_transactions" t
    WHERE t."date" >= ${sixMonthsAgo}
    GROUP BY 1`;
  const cashFlow = [-5, -4, -3, -2, -1, 0].map((offset) => {
    const month = monthLabel(offset);
    const row = flow.find((f) => f.month === month);
    return { month, received: row?.received ?? 0, sent: row?.sent ?? 0 };
  });

  // Sale vs purchase per month of this year
  const year = Number(todayBusinessDate().slice(0, 4));
  const yearRange = { gte: parseBusinessDate(`${year}-01-01`), lt: parseBusinessDate(`${year + 1}-01-01`) };
  const [yearSales, yearPurchases] = await Promise.all([
    prisma.$queryRaw<{ m: number; amount: number }[]>`
      SELECT EXTRACT(MONTH FROM o."createdAt" + ${BD})::int AS m, COALESCE(SUM(o."totalAmount"), 0)::float AS amount
      FROM "orders" o WHERE ${NOT_CANCELLED} ${rangeSql(Prisma.sql`o."createdAt"`, yearRange)} GROUP BY 1`,
    prisma.$queryRaw<{ m: number; amount: number }[]>`
      SELECT EXTRACT(MONTH FROM p."date" + ${BD})::int AS m, COALESCE(SUM(p."grandTotal"), 0)::float AS amount
      FROM "purchases" p WHERE TRUE ${rangeSql(Prisma.sql`p."date"`, yearRange)}
      ${warehouseId ? Prisma.sql`AND p."warehouseId" = ${warehouseId}` : Prisma.empty}
      GROUP BY 1`,
  ]);
  const yearly = Array.from({ length: 12 }, (_, i) => ({
    month: `${year}-${String(i + 1).padStart(2, "0")}`,
    sale: yearSales.find((r) => r.m === i + 1)?.amount ?? 0,
    purchase: yearPurchases.find((r) => r.m === i + 1)?.amount ?? 0,
  }));

  // This month: payment received vs sent
  const thisMonth = monthRange(todayBusinessDate().slice(0, 7));
  const monthMoney = await prisma.accountTransaction.groupBy({
    by: ["direction"],
    where: { date: thisMonth, sourceType: { notIn: ["OPENING", "TRANSFER_IN", "TRANSFER_OUT"] } },
    _sum: { amount: true },
  });
  const moneyOf = (direction: TxDirection) => num(monthMoney.find((m) => m.direction === direction)?._sum.amount);

  const yearStart = yearRange.gte;
  const [bestMonthQty, bestYearQty, bestYearAmount, threshold] = await Promise.all([
    bestSellers(thisMonth, "qty", 5),
    bestSellers({ gte: yearStart }, "qty", 5),
    bestSellers({ gte: yearStart }, "amount", 5),
    prisma.siteSetting.findUnique({ where: { id: "default" }, select: { lowStockThreshold: true } }),
  ]);

  const [lowStock, topCustomers, recentOrders, recentPurchases, recentPayments] = await Promise.all([
    prisma.product.findMany({
      where: { status: { not: ProductStatus.DELETED }, stock: { lte: threshold?.lowStockThreshold ?? 5 } },
      orderBy: { stock: "asc" },
      take: 5,
      select: { id: true, name: true, sku: true, stock: true, images: true },
    }),
    prisma.$queryRaw<{ name: string; phone: string; orders: number; amount: number }[]>`
      SELECT COALESCE(MAX(o."fullName"), 'Customer') AS name, o."phone" AS phone,
        COUNT(*)::int AS orders, COALESCE(SUM(o."totalAmount"), 0)::float AS amount
      FROM "orders" o
      WHERE ${NOT_CANCELLED} AND o."phone" IS NOT NULL AND o."phone" <> 'N/A' ${rangeSql(Prisma.sql`o."createdAt"`, thisMonth)}
      GROUP BY o."phone" ORDER BY amount DESC LIMIT 5`,
    prisma.order.findMany({
      orderBy: { createdAt: "desc" },
      take: 5,
      select: { id: true, orderNumber: true, fullName: true, totalAmount: true, orderStatus: true, paymentStatus: true, createdAt: true },
    }),
    prisma.purchase.findMany({
      where: scope,
      orderBy: { createdAt: "desc" },
      take: 5,
      select: {
        id: true,
        referenceNo: true,
        date: true,
        grandTotal: true,
        status: true,
        paymentStatus: true,
        supplier: { select: { companyName: true } },
      },
    }),
    prisma.payment.findMany({
      orderBy: { createdAt: "desc" },
      take: 5,
      select: {
        id: true,
        reference: true,
        date: true,
        amount: true,
        method: true,
        order: { select: { orderNumber: true } },
        purchase: { select: { referenceNo: true } },
      },
    }),
  ]);

  return {
    period: { from: range.gte, to: range.lt },
    kpis: {
      revenue,
      saleReturn: num(saleReturn._sum.refundAmount),
      purchase: purchaseTotal,
      purchaseReturn: purchaseReturnTotal,
      profit: revenue + purchaseReturnTotal - purchaseTotal,
      expense: num(expense._sum.amount),
      purchaseDue: num(purchaseDue._sum.grandTotal) - num(purchaseDue._sum.paidAmount),
      orderCount: sale._count,
    },
    cashFlow,
    yearly,
    thisMonthMoney: {
      received: moneyOf(TxDirection.CREDIT),
      sent: moneyOf(TxDirection.DEBIT),
      net: moneyOf(TxDirection.CREDIT) - moneyOf(TxDirection.DEBIT),
    },
    bestSellers: { monthByQty: bestMonthQty, yearByQty: bestYearQty, yearByAmount: bestYearAmount },
    lowStock,
    topCustomers,
    recent: { orders: recentOrders, purchases: recentPurchases, payments: recentPayments },
  };
};

// ── Best sellers ─────────────────────────────────────────────────────

const bestSellers = (range: Range, by: "qty" | "amount", limit = 10) =>
  prisma.$queryRaw<{ productId: string; name: string; sku: string | null; qty: number; amount: number }[]>`
    SELECT oi."productId", p."name", p."sku",
      SUM(oi."quantity" - oi."returnedQuantity")::int AS qty,
      COALESCE(SUM(oi."price" * (oi."quantity" - oi."returnedQuantity")), 0)::float AS amount
    FROM "order_items" oi
    JOIN "orders" o ON o."id" = oi."orderId"
    JOIN "products" p ON p."id" = oi."productId"
    WHERE ${NOT_CANCELLED} ${rangeSql(Prisma.sql`o."createdAt"`, range)}
    GROUP BY oi."productId", p."name", p."sku"
    HAVING SUM(oi."quantity" - oi."returnedQuantity") > 0
    ORDER BY ${by === "qty" ? Prisma.sql`qty` : Prisma.sql`amount`} DESC
    LIMIT ${limit}`;

const getBestSellers = (q: Q) => {
  const range = dateRange(q.from, q.to) ?? monthRange(todayBusinessDate().slice(0, 7));
  return Promise.all([bestSellers(range, "qty", 20), bestSellers(range, "amount", 20)]).then(([byQty, byAmount]) => ({
    byQty,
    byAmount,
  }));
};

// ── Profit and loss (6.2) ────────────────────────────────────────────

const getProfitLoss = async (q: Q) => {
  const range = requireRange(q);
  const docRange = { date: range };

  const [sale, salePaid, saleReturn, purchase, purchaseReturn, expense, payroll, cogs] = await Promise.all([
    prisma.order.aggregate({
      where: { createdAt: range, orderStatus: { not: OrderStatus.CANCELLED } },
      _count: true,
      _sum: { totalAmount: true, vatAmount: true },
    }),
    prisma.order.aggregate({
      where: { createdAt: range, orderStatus: { not: OrderStatus.CANCELLED }, paymentStatus: "PAID" },
      _sum: { totalAmount: true },
    }),
    prisma.orderReturn.aggregate({ where: { createdAt: range }, _count: true, _sum: { refundAmount: true } }),
    prisma.purchase.aggregate({
      where: docRange,
      _count: true,
      _sum: { grandTotal: true, paidAmount: true, totalTax: true, orderTax: true },
    }),
    prisma.purchaseReturn.aggregate({ where: docRange, _count: true, _sum: { grandTotal: true, totalTax: true, orderTax: true } }),
    prisma.expense.aggregate({ where: docRange, _count: true, _sum: { amount: true } }),
    prisma.payroll.aggregate({ where: docRange, _count: true, _sum: { amount: true } }),
    // Gross profit by COGS: (sale price - cost at time of sale) x net qty sold
    prisma.$queryRaw<{ revenue: number; cost: number }[]>`
      SELECT COALESCE(SUM(oi."price" * (oi."quantity" - oi."returnedQuantity")), 0)::float AS revenue,
        COALESCE(SUM(COALESCE(oi."costPrice", pv."purchasePrice", p."purchasePrice") * (oi."quantity" - oi."returnedQuantity")), 0)::float AS cost
      FROM "order_items" oi
      JOIN "orders" o ON o."id" = oi."orderId"
      JOIN "products" p ON p."id" = oi."productId"
      LEFT JOIN "product_variants" pv ON pv."id" = oi."productVariantId"
      WHERE ${NOT_CANCELLED} ${rangeSql(Prisma.sql`o."createdAt"`, range)}`,
  ]);

  // Payments received / sent, by method
  const [received, sent] = await Promise.all([
    prisma.$queryRaw<{ method: string; count: number; amount: number }[]>`
      SELECT pm."method"::text AS method, COUNT(*)::int AS count, COALESCE(SUM(pm."amount"), 0)::float AS amount
      FROM "payments" pm WHERE pm."orderId" IS NOT NULL ${rangeSql(Prisma.sql`pm."date"`, range)} GROUP BY 1`,
    prisma.$queryRaw<{ method: string; count: number; amount: number }[]>`
      SELECT pm."method"::text AS method, COUNT(*)::int AS count, COALESCE(SUM(pm."amount"), 0)::float AS amount
      FROM "payments" pm WHERE pm."purchaseId" IS NOT NULL ${rangeSql(Prisma.sql`pm."date"`, range)} GROUP BY 1`,
  ]);
  const total = (rows: { count: number; amount: number }[]) => ({
    count: rows.reduce((s, r) => s + r.count, 0),
    amount: rows.reduce((s, r) => s + r.amount, 0),
  });

  const saleTotal = num(sale._sum.totalAmount);
  const purchaseTotal = num(purchase._sum.grandTotal);
  const saleReturnTotal = num(saleReturn._sum.refundAmount);
  const purchaseReturnTotal = num(purchaseReturn._sum.grandTotal);
  const expenseTotal = num(expense._sum.amount);
  const payrollTotal = num(payroll._sum.amount);
  const receivedTotal = total(received);
  const sentTotal = total(sent);

  return {
    range: { from: q.from, to: q.to },
    sale: { count: sale._count, total: saleTotal, paid: num(salePaid._sum.totalAmount), tax: num(sale._sum.vatAmount) },
    saleReturn: { count: saleReturn._count, total: saleReturnTotal },
    purchase: {
      count: purchase._count,
      total: purchaseTotal,
      paid: num(purchase._sum.paidAmount),
      tax: num(purchase._sum.totalTax) + num(purchase._sum.orderTax),
    },
    purchaseReturn: {
      count: purchaseReturn._count,
      total: purchaseReturnTotal,
      tax: num(purchaseReturn._sum.totalTax) + num(purchaseReturn._sum.orderTax),
    },
    expense: { count: expense._count, total: expenseTotal },
    payroll: { count: payroll._count, total: payrollTotal },
    profit: {
      gross: saleTotal - purchaseTotal,
      net: saleTotal - purchaseTotal + purchaseReturnTotal - expenseTotal - payrollTotal,
      cogsRevenue: cogs[0]?.revenue ?? 0,
      cogs: cogs[0]?.cost ?? 0,
      grossByCogs: (cogs[0]?.revenue ?? 0) - (cogs[0]?.cost ?? 0),
    },
    paymentReceived: { ...receivedTotal, byMethod: received },
    paymentSent: { ...sentTotal, byMethod: sent },
    cashInHand: receivedTotal.amount - sentTotal.amount - expenseTotal - payrollTotal,
    perWarehouse: await perWarehouse(range),
  };
};

// Sales per warehouse come from the stock ledger: each SALE movement points
// at the order item it fulfilled
const perWarehouse = async (range: Range) => {
  const warehouses = await prisma.warehouse.findMany({ where: { isActive: true }, select: { id: true, name: true } });
  const [sales, saleReturns, purchases, purchaseReturns, expenses] = await Promise.all([
    prisma.$queryRaw<{ warehouseId: string; amount: number }[]>`
      SELECT m."warehouseId", COALESCE(SUM(-m."qty" * oi."price"), 0)::float AS amount
      FROM "stock_movements" m JOIN "order_items" oi ON oi."id" = m."sourceItemId"
      WHERE m."sourceType" = 'order' AND m."type" = 'SALE' ${rangeSql(Prisma.sql`m."date"`, range)}
      GROUP BY 1`,
    prisma.$queryRaw<{ warehouseId: string; amount: number }[]>`
      SELECT m."warehouseId", COALESCE(SUM(m."qty" * oi."price"), 0)::float AS amount
      FROM "stock_movements" m JOIN "order_items" oi ON oi."id" = m."sourceItemId"
      WHERE m."sourceType" = 'order-return' ${rangeSql(Prisma.sql`m."date"`, range)}
      GROUP BY 1`,
    prisma.purchase.groupBy({ by: ["warehouseId"], where: { date: range }, _sum: { grandTotal: true } }),
    prisma.purchaseReturn.groupBy({ by: ["warehouseId"], where: { date: range }, _sum: { grandTotal: true } }),
    prisma.expense.groupBy({ by: ["warehouseId"], where: { date: range }, _sum: { amount: true } }),
  ]);

  return warehouses.map((w) => {
    const sale = sales.find((s) => s.warehouseId === w.id)?.amount ?? 0;
    const saleReturn = saleReturns.find((s) => s.warehouseId === w.id)?.amount ?? 0;
    const purchase = num(purchases.find((p) => p.warehouseId === w.id)?._sum.grandTotal);
    const purchaseReturn = num(purchaseReturns.find((p) => p.warehouseId === w.id)?._sum.grandTotal);
    const expense = num(expenses.find((e) => e.warehouseId === w.id)?._sum.amount);
    return {
      ...w,
      sale,
      saleReturn,
      purchase,
      purchaseReturn,
      expense,
      profit: sale - saleReturn - purchase + purchaseReturn - expense,
    };
  });
};

// ── Daily / monthly purchase and sale (4.6, 6.3) ─────────────────────

const PURCHASE_SUMS = Prisma.sql`
  COALESCE(SUM(p."totalDiscount"), 0)::float AS "totalDiscount",
  COALESCE(SUM(p."orderDiscount"), 0)::float AS "orderDiscount",
  COALESCE(SUM(p."totalTax"), 0)::float AS "totalTax",
  COALESCE(SUM(p."orderTax"), 0)::float AS "orderTax",
  COALESCE(SUM(p."shippingCost"), 0)::float AS "shippingCost",
  COALESCE(SUM(p."grandTotal"), 0)::float AS "grandTotal",
  COUNT(*)::int AS count`;

const SALE_SUMS = Prisma.sql`
  COALESCE(SUM(o."discountAmount"), 0)::float AS "discount",
  COALESCE(SUM(o."vatAmount"), 0)::float AS "tax",
  COALESCE(SUM(o."shippingFee"), 0)::float AS "shippingFee",
  COALESCE(SUM(o."totalAmount"), 0)::float AS "grandTotal",
  COUNT(*)::int AS count`;

const periodReport = async (kind: "purchase" | "sale", grain: "day" | "month", q: Q) => {
  const year = yearOf(q.year);
  let range: Range;
  let keys: string[];
  if (grain === "day") {
    const month = Number(q.month) || Number(todayBusinessDate().slice(5, 7));
    if (month < 1 || month > 12) throw new AppError(status.BAD_REQUEST, "Invalid month");
    const ym = `${year}-${String(month).padStart(2, "0")}`;
    range = monthRange(ym);
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
    keys = Array.from({ length: days }, (_, i) => `${ym}-${String(i + 1).padStart(2, "0")}`);
  } else {
    range = { gte: parseBusinessDate(`${year}-01-01`), lt: parseBusinessDate(`${year + 1}-01-01`) };
    keys = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`);
  }
  const fmt = grain === "day" ? "YYYY-MM-DD" : "YYYY-MM";

  const rows =
    kind === "purchase"
      ? await prisma.$queryRaw<Record<string, number | string>[]>`
          SELECT to_char(p."date" + ${BD}, ${fmt}) AS key, ${PURCHASE_SUMS}
          FROM "purchases" p WHERE TRUE ${rangeSql(Prisma.sql`p."date"`, range)}
          ${q.warehouseId ? Prisma.sql`AND p."warehouseId" = ${q.warehouseId}` : Prisma.empty}
          GROUP BY 1`
      : await prisma.$queryRaw<Record<string, number | string>[]>`
          SELECT to_char(o."createdAt" + ${BD}, ${fmt}) AS key, ${SALE_SUMS}
          FROM "orders" o WHERE ${NOT_CANCELLED} ${rangeSql(Prisma.sql`o."createdAt"`, range)}
          GROUP BY 1`;

  const data = keys.map((key) => rows.find((r) => r.key === key) ?? { key, count: 0 });
  const totals: Record<string, number> = {};
  for (const row of rows) {
    for (const [k, v] of Object.entries(row)) if (typeof v === "number") totals[k] = (totals[k] ?? 0) + v;
  }
  return { year, month: grain === "day" ? Number(q.month) || Number(todayBusinessDate().slice(5, 7)) : null, rows: data, totals };
};

// ── Purchase report (per product), payment report, due report ────────

const getPurchaseProducts = async (q: Q) => {
  const range = requireRange(q);
  return prisma.$queryRaw<
    { productId: string; variantId: string | null; name: string; combination: string | null; sku: string | null; qty: number; received: number; amount: number }[]
  >`
    SELECT pi."productId", pi."variantId", p."name", pv."combination", COALESCE(pv."sku", p."sku") AS sku,
      SUM(pi."qty")::int AS qty, SUM(pi."received")::int AS received, COALESCE(SUM(pi."total"), 0)::float AS amount
    FROM "purchase_items" pi
    JOIN "purchases" pu ON pu."id" = pi."purchaseId"
    JOIN "products" p ON p."id" = pi."productId"
    LEFT JOIN "product_variants" pv ON pv."id" = pi."variantId"
    WHERE TRUE ${rangeSql(Prisma.sql`pu."date"`, range)}
    ${q.warehouseId ? Prisma.sql`AND pu."warehouseId" = ${q.warehouseId}` : Prisma.empty}
    GROUP BY pi."productId", pi."variantId", p."name", pv."combination", pv."sku", p."sku"
    ORDER BY amount DESC`;
};

const getPaymentReport = async (q: Q) => {
  const range = requireRange(q);
  const payments = await prisma.payment.findMany({
    where: {
      date: range,
      ...(q.type === "sale" && { orderId: { not: null } }),
      ...(q.type === "purchase" && { purchaseId: { not: null } }),
    },
    orderBy: { date: "asc" },
    take: 5000,
    select: {
      id: true,
      date: true,
      reference: true,
      amount: true,
      method: true,
      order: { select: { id: true, orderNumber: true } },
      purchase: { select: { id: true, referenceNo: true } },
      account: { select: { name: true } },
      createdBy: { select: { name: true } },
    },
  });
  return { rows: payments, total: payments.reduce((s, p) => s.plus(p.amount), D(0)) };
};

// Purchases still owed: supplier, reference, total, paid, due
const getDueReport = async (q: Q) => {
  const range = dateRange(q.from, q.to);
  const purchases = await prisma.purchase.findMany({
    where: {
      paymentStatus: { not: PurchasePaymentStatus.PAID },
      ...(range && { date: range }),
      ...(q.supplierId && { supplierId: q.supplierId }),
    },
    orderBy: { date: "asc" },
    take: 5000,
    select: {
      id: true,
      date: true,
      referenceNo: true,
      grandTotal: true,
      paidAmount: true,
      supplier: { select: { id: true, companyName: true, name: true } },
    },
  });
  const rows = purchases
    .map((p) => ({ ...p, due: p.grandTotal.minus(p.paidAmount) }))
    .filter((p) => p.due.gt(0));
  return {
    rows,
    totals: {
      grandTotal: rows.reduce((s, r) => s.plus(r.grandTotal), D(0)),
      paid: rows.reduce((s, r) => s.plus(r.paidAmount), D(0)),
      due: rows.reduce((s, r) => s.plus(r.due), D(0)),
    },
  };
};

// ── Supplier report (1.5) ────────────────────────────────────────────

const getSupplierReport = async (q: Q) => {
  if (!q.supplierId) throw new AppError(status.BAD_REQUEST, "Choose a supplier");
  const supplier = await prisma.supplier.findUnique({ where: { id: q.supplierId } });
  if (!supplier) throw new AppError(status.NOT_FOUND, "Supplier not found");
  const range = dateRange(q.from, q.to);
  const dateWhere = range && { date: range };

  const itemSelect = {
    qty: true,
    product: { select: { name: true } },
    variant: { select: { combination: true } },
  };
  const [purchases, payments, returns] = await Promise.all([
    prisma.purchase.findMany({
      where: { supplierId: supplier.id, ...dateWhere },
      orderBy: { date: "asc" },
      select: {
        id: true,
        date: true,
        referenceNo: true,
        status: true,
        paymentStatus: true,
        grandTotal: true,
        paidAmount: true,
        warehouse: { select: { name: true } },
        items: { select: itemSelect },
      },
    }),
    prisma.payment.findMany({
      where: { purchase: { supplierId: supplier.id }, ...dateWhere },
      orderBy: { date: "asc" },
      select: { id: true, date: true, reference: true, amount: true, method: true, purchase: { select: { referenceNo: true } } },
    }),
    prisma.purchaseReturn.findMany({
      where: { supplierId: supplier.id, ...dateWhere },
      orderBy: { date: "asc" },
      select: {
        id: true,
        date: true,
        referenceNo: true,
        refundMode: true,
        grandTotal: true,
        warehouse: { select: { name: true } },
        items: { select: itemSelect },
      },
    }),
  ]);

  const totalPurchased = purchases.reduce((s, p) => s.plus(p.grandTotal), D(0));
  const totalPaid = payments.reduce((s, p) => s.plus(p.amount), D(0));
  const totalReturned = returns.reduce((s, r) => s.plus(r.grandTotal), D(0));
  const adjusted = returns.filter((r) => r.refundMode === RefundMode.ADJUST_DUE).reduce((s, r) => s.plus(r.grandTotal), D(0));

  return {
    supplier: { id: supplier.id, name: supplier.name, companyName: supplier.companyName },
    purchases: purchases.map((p) => ({ ...p, due: p.grandTotal.minus(p.paidAmount) })),
    payments,
    returns,
    summary: {
      totalPurchased,
      totalPaid,
      totalReturned,
      // Due created in the period (purchases - payments - returns adjusted against due)
      due: totalPurchased.minus(totalPaid).minus(adjusted),
    },
  };
};

// ── Inventory reports (2.6) ──────────────────────────────────────────

const getExpiryReport = async (q: Q) => {
  const range = requireRange(q);
  return prisma.purchaseItem.findMany({
    where: { expireDate: range, received: { gt: 0 } },
    orderBy: { expireDate: "asc" },
    take: 5000,
    select: {
      id: true,
      expireDate: true,
      qty: true,
      received: true,
      product: { select: { id: true, name: true, sku: true } },
      variant: { select: { combination: true, sku: true } },
      purchase: { select: { id: true, referenceNo: true, date: true, warehouse: { select: { name: true } } } },
    },
  });
};

// One warehouse in a date range: purchases, sales, sale returns, expenses
const getWarehouseReport = async (q: Q) => {
  if (!q.warehouseId) throw new AppError(status.BAD_REQUEST, "Choose a warehouse");
  const range = requireRange(q);
  const warehouseId = q.warehouseId;

  const movementLines = (sourceType: string) =>
    prisma.$queryRaw<
      { date: Date; orderId: string; orderNumber: string | null; product: string; combination: string | null; qty: number; amount: number }[]
    >`
      SELECT m."date", o."id" AS "orderId", o."orderNumber", p."name" AS product, pv."combination",
        ABS(m."qty")::int AS qty, (ABS(m."qty") * oi."price")::float AS amount
      FROM "stock_movements" m
      JOIN "order_items" oi ON oi."id" = m."sourceItemId"
      JOIN "orders" o ON o."id" = oi."orderId"
      JOIN "products" p ON p."id" = m."productId"
      LEFT JOIN "product_variants" pv ON pv."id" = m."variantId"
      WHERE m."warehouseId" = ${warehouseId} AND m."sourceType" = ${sourceType} ${rangeSql(Prisma.sql`m."date"`, range)}
      ORDER BY m."date" ASC LIMIT 5000`;

  const [warehouse, purchases, sales, saleReturns, expenses] = await Promise.all([
    prisma.warehouse.findUnique({ where: { id: warehouseId }, select: { id: true, name: true } }),
    prisma.purchase.findMany({
      where: { warehouseId, date: range },
      orderBy: { date: "asc" },
      select: {
        id: true,
        date: true,
        referenceNo: true,
        grandTotal: true,
        paidAmount: true,
        status: true,
        supplier: { select: { companyName: true } },
        items: { select: { qty: true, received: true, product: { select: { name: true } }, variant: { select: { combination: true } } } },
      },
    }),
    movementLines("order"),
    movementLines("order-return"),
    prisma.expense.findMany({
      where: { warehouseId, date: range },
      orderBy: { date: "asc" },
      select: { id: true, date: true, referenceNo: true, name: true, amount: true, category: { select: { name: true } } },
    }),
  ]);
  if (!warehouse) throw new AppError(status.NOT_FOUND, "Warehouse not found");
  return { warehouse, purchases, sales, saleReturns, expenses };
};

// ── HRM reports (5.3) ────────────────────────────────────────────────

// Working days = days of the month (up to today) except Fridays, the weekly
// holiday. absent = working days - present - late - approved leave days.
const getAttendanceReport = async (q: Q) => {
  const month = q.month && /^\d{4}-\d{2}$/.test(q.month) ? q.month : todayBusinessDate().slice(0, 7);
  const start = new Date(`${month}-01T00:00:00Z`);
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  const today = new Date(`${todayBusinessDate()}T00:00:00Z`);

  const workingDays: string[] = [];
  for (let d = new Date(start); d < end && d <= today; d = new Date(d.getTime() + 86_400_000)) {
    if (d.getUTCDay() !== 5) workingDays.push(d.toISOString().slice(0, 10));
  }

  const employees = await prisma.employee.findMany({
    where: {
      isActive: true,
      ...(q.departmentId && { departmentId: q.departmentId }),
      ...(q.employeeId && { id: q.employeeId }),
    },
    orderBy: { name: "asc" },
    select: { id: true, name: true, userId: true, department: { select: { name: true } } },
  });
  const [counts, holidays] = await Promise.all([
    prisma.attendance.groupBy({
      by: ["employeeId", "status"],
      where: { employeeId: { in: employees.map((e) => e.id) }, date: { gte: start, lt: end } },
      _count: true,
    }),
    prisma.holiday.findMany({
      where: {
        isApproved: true,
        userId: { in: employees.map((e) => e.userId).filter((id): id is string => !!id) },
        fromDate: { lt: end },
        toDate: { gte: start },
      },
    }),
  ]);

  const rows = employees.map((e) => {
    const countOf = (s: string) => counts.find((c) => c.employeeId === e.id && c.status === s)?._count ?? 0;
    const leaveDays = new Set<string>();
    for (const h of holidays.filter((h) => h.userId === e.userId)) {
      for (const day of workingDays) {
        const d = new Date(`${day}T00:00:00Z`);
        if (d >= h.fromDate && d <= h.toDate) leaveDays.add(day);
      }
    }
    const present = countOf("PRESENT");
    const late = countOf("LATE");
    return {
      employeeId: e.id,
      name: e.name,
      department: e.department.name,
      present,
      late,
      leave: leaveDays.size,
      absent: Math.max(0, workingDays.length - present - late - leaveDays.size),
    };
  });
  return { month, workingDays: workingDays.length, rows };
};

const getPayrollReport = async (q: Q) => {
  const range = q.month ? monthRange(q.month) : requireRange(q);
  const payrolls = await prisma.payroll.findMany({
    where: q.month ? { OR: [{ month: q.month }, { month: null, date: range }] } : { date: range },
    orderBy: { date: "asc" },
    select: {
      id: true,
      date: true,
      month: true,
      referenceNo: true,
      amount: true,
      method: true,
      employee: { select: { name: true, department: { select: { id: true, name: true } } } },
      account: { select: { name: true } },
    },
  });
  const byDepartment = new Map<string, { department: string; count: number; amount: Prisma.Decimal }>();
  for (const p of payrolls) {
    const key = p.employee.department.id;
    const entry = byDepartment.get(key) ?? { department: p.employee.department.name, count: 0, amount: D(0) };
    entry.count += 1;
    entry.amount = entry.amount.plus(p.amount);
    byDepartment.set(key, entry);
  }
  return {
    rows: payrolls,
    byDepartment: [...byDepartment.values()],
    total: payrolls.reduce((s, p) => s.plus(p.amount), D(0)),
  };
};

// What one user created in a range
const getUserReport = async (q: Q) => {
  if (!q.userId) throw new AppError(status.BAD_REQUEST, "Choose a user");
  const range = requireRange(q);
  const createdById = q.userId;
  const [user, purchases, payments, expenses, payrolls] = await Promise.all([
    prisma.user.findUnique({ where: { id: createdById }, select: { id: true, name: true, email: true } }),
    prisma.purchase.findMany({
      where: { createdById, date: range },
      select: { id: true, date: true, referenceNo: true, grandTotal: true, paidAmount: true, status: true },
      orderBy: { date: "asc" },
    }),
    prisma.payment.findMany({
      where: { createdById, date: range },
      select: {
        id: true,
        date: true,
        reference: true,
        amount: true,
        method: true,
        order: { select: { orderNumber: true } },
        purchase: { select: { referenceNo: true } },
      },
      orderBy: { date: "asc" },
    }),
    prisma.expense.findMany({
      where: { createdById, date: range },
      select: { id: true, date: true, referenceNo: true, name: true, amount: true },
      orderBy: { date: "asc" },
    }),
    prisma.payroll.findMany({
      where: { createdById, date: range },
      select: { id: true, date: true, referenceNo: true, amount: true, employee: { select: { name: true } } },
      orderBy: { date: "asc" },
    }),
  ]);
  if (!user) throw new AppError(status.NOT_FOUND, "User not found");
  return { user, purchases, payments, expenses, payrolls };
};

// Dashboard users who may appear in the user report
const getUserOptions = () =>
  prisma.user.findMany({
    where: { role: { in: ["ADMIN", "SUPER_ADMIN"] }, isDeleted: false },
    select: { id: true, name: true, email: true },
    orderBy: { name: "asc" },
  });

export const ErpReportService = {
  getDashboard,
  getBestSellers,
  getProfitLoss,
  getDailyPurchase: (q: Q) => periodReport("purchase", "day", q),
  getMonthlyPurchase: (q: Q) => periodReport("purchase", "month", q),
  getDailySale: (q: Q) => periodReport("sale", "day", q),
  getMonthlySale: (q: Q) => periodReport("sale", "month", q),
  getPurchaseProducts,
  getPaymentReport,
  getDueReport,
  getSupplierReport,
  getExpiryReport,
  getWarehouseReport,
  getAttendanceReport,
  getPayrollReport,
  getUserReport,
  getUserOptions,
};
