// Posts e-commerce / POS order money to the accounting ledger.
//   order becomes PAID          -> Payment (SPR-...) + CREDIT SALE_PAYMENT
//   order PAID -> REFUNDED      -> DEBIT SALE_RETURN for what is still held
//   items returned on a PAID order -> DEBIT SALE_RETURN for the refund
//   PAID -> PENDING / FAILED    -> a correction: every money record of the order is undone
//   order deleted               -> every money record of the order is undone
// The account comes from ErpSetting.paymentAccounts (keyed by the order's
// payment method), else the default account. Without any account nothing is
// posted, so checkout never fails because accounting is not set up.
import { Prisma } from "../../generated/prisma/client";
import { PaymentMethod, PaymentStatus, TxDirection } from "../../generated/prisma/enums";
import { D, getErpSetting } from "./erp";
import { nextReference, Tx } from "./inventory";
import { getDefaultAccountId, postTransaction, reverseTransactions } from "./ledger";

const methodKey = (paymentMethod: string | null | undefined) => (paymentMethod || "COD").trim().toUpperCase();

export const toPaymentMethod = (paymentMethod: string | null | undefined): PaymentMethod => {
  const key = methodKey(paymentMethod);
  if (["COD", "CASH"].includes(key)) return PaymentMethod.CASH;
  if (["CARD", "SSLCOMMERZ", "STRIPE"].includes(key)) return PaymentMethod.CARD;
  if (["BKASH", "NAGAD", "ROCKET", "MFS"].includes(key)) return PaymentMethod.MOBILE_BANKING;
  if (key === "BANK") return PaymentMethod.BANK;
  if (key === "CHEQUE") return PaymentMethod.CHEQUE;
  return PaymentMethod.OTHER;
};

const accountFor = async (tx: Tx, paymentMethod: string | null | undefined) => {
  const setting = await getErpSetting(tx);
  const map = (setting.paymentAccounts ?? {}) as Record<string, string>;
  const mapped = map[methodKey(paymentMethod)];
  if (mapped) {
    const account = await tx.moneyAccount.findFirst({ where: { id: mapped, isActive: true }, select: { id: true } });
    if (account) return account.id;
  }
  return getDefaultAccountId(tx);
};

interface OrderMoney {
  id: string;
  orderNumber: string | null;
  totalAmount: number;
  paymentMethod: string | null;
  paymentValId?: string | null;
}

// Money still held for the order: payments received minus refunds paid out
const heldForOrder = async (tx: Tx, orderId: string) => {
  const payments = await tx.payment.findMany({ where: { orderId }, select: { id: true } });
  const [received, refunded] = await Promise.all([
    tx.accountTransaction.aggregate({
      where: { sourceType: "SALE_PAYMENT", sourceId: { in: payments.map((p) => p.id) } },
      _sum: { amount: true },
    }),
    tx.accountTransaction.aggregate({ where: { sourceType: "SALE_RETURN", sourceId: orderId }, _sum: { amount: true } }),
  ]);
  return D(received._sum.amount).minus(D(refunded._sum.amount));
};

// Refunds go out of the account the latest payment came into
const refundAccount = async (tx: Tx, order: OrderMoney) => {
  const last = await tx.payment.findFirst({ where: { orderId: order.id }, orderBy: { createdAt: "desc" } });
  return last?.accountId ?? (await accountFor(tx, order.paymentMethod));
};

export const recordSalePayment = async (
  tx: Tx,
  order: OrderMoney,
  options: { userId?: string | null; change?: number; date?: Date } = {},
) => {
  const accountId = await accountFor(tx, order.paymentMethod);
  const amount = D(order.totalAmount).toDecimalPlaces(2);
  if (!accountId || amount.lte(0)) return null;

  const date = options.date ?? new Date();
  const payment = await tx.payment.create({
    data: {
      reference: await nextReference(tx, "spr"),
      date,
      orderId: order.id,
      accountId,
      amount,
      change: D(options.change ?? 0),
      method: toPaymentMethod(order.paymentMethod),
      gatewayRef: order.paymentValId ?? null,
      createdById: options.userId ?? null,
    },
  });
  await postTransaction(tx, {
    accountId,
    direction: TxDirection.CREDIT,
    amount,
    date,
    sourceType: "SALE_PAYMENT",
    sourceId: payment.id,
    reference: payment.reference,
    note: `Payment for order ${order.orderNumber ?? order.id}`,
    userId: options.userId,
  });
  return payment;
};

export const recordSaleRefund = async (
  tx: Tx,
  order: OrderMoney,
  amount: Prisma.Decimal | number,
  options: { userId?: string | null; note?: string } = {},
) => {
  const held = await heldForOrder(tx, order.id);
  const refund = Prisma.Decimal.min(D(amount), held).toDecimalPlaces(2);
  if (refund.lte(0)) return null;
  const accountId = await refundAccount(tx, order);
  if (!accountId) return null;

  return postTransaction(tx, {
    accountId,
    direction: TxDirection.DEBIT,
    amount: refund,
    date: new Date(),
    sourceType: "SALE_RETURN",
    sourceId: order.id,
    reference: order.orderNumber,
    note: options.note ?? `Refund for order ${order.orderNumber ?? order.id}`,
    userId: options.userId,
  });
};

// Removes every money record of an order (correction or delete)
export const undoOrderMoney = async (tx: Tx, orderId: string) => {
  const payments = await tx.payment.findMany({ where: { orderId }, select: { id: true } });
  for (const payment of payments) await reverseTransactions(tx, "SALE_PAYMENT", payment.id);
  await reverseTransactions(tx, "SALE_RETURN", orderId);
  if (payments.length) await tx.payment.deleteMany({ where: { orderId } });
};

export const syncOrderPayment = async (
  tx: Tx,
  order: OrderMoney,
  previous: PaymentStatus,
  next: PaymentStatus,
  userId?: string | null,
) => {
  if (previous === next) return;
  if (next === PaymentStatus.PAID) {
    await recordSalePayment(tx, order, { userId });
  } else if (previous === PaymentStatus.PAID) {
    if (next === PaymentStatus.REFUNDED) await recordSaleRefund(tx, order, await heldForOrder(tx, order.id), { userId });
    else await undoOrderMoney(tx, order.id);
  }
};
