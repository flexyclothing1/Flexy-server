// How orders move stock (see lib/inventory.ts):
//   placed          SALE out of the default warehouse first     ("order")
//   cancelled       what is still out goes back                 ("order-cancel")
//   re-opened       the cancel restock is undone                ("order-cancel" reversed)
//   item edited     the item's sale is undone and taken again   ("order")
//   returned        returned pieces go back                     ("order-return")
// Orders placed before warehouses existed have no "order" rows; their item
// edits put the old quantity back as an "order-edit" row instead.
import status from "http-status";
import { OrderStatus, StockMoveType } from "../../../generated/prisma/enums";
import AppError from "../../errorHelpers/AppError";
import { getDefaultWarehouseId, moveStock, reverseStock, takeStock, Tx } from "../../lib/inventory";

interface OrderItemStock {
  id: string;
  productId: string;
  productVariantId: string | null;
  quantity: number;
  returnedQuantity: number;
}

// Puts `qty` pieces of an item back where its sale took them from (a sale
// may have been split over several warehouses). Older orders without sale
// rows restock the default warehouse.
const restockItem = async (
  tx: Tx,
  orderId: string,
  item: { id: string; productId: string; productVariantId: string | null },
  qty: number,
  sourceType: "order-cancel" | "order-return",
) => {
  const sales = await tx.stockMovement.findMany({
    where: { sourceType: "order", sourceId: orderId, sourceItemId: item.id },
    orderBy: { createdAt: "asc" },
    select: { warehouseId: true, qty: true },
  });

  const parts: { warehouseId: string; qty: number }[] = [];
  let remaining = qty;
  for (const sale of sales) {
    if (remaining === 0) break;
    const back = Math.min(-sale.qty, remaining);
    parts.push({ warehouseId: sale.warehouseId, qty: back });
    remaining -= back;
  }
  if (remaining > 0) parts.push({ warehouseId: await getDefaultWarehouseId(tx), qty: remaining });

  for (const part of parts) {
    await moveStock(tx, {
      productId: item.productId,
      variantId: item.productVariantId,
      warehouseId: part.warehouseId,
      qty: part.qty,
      type: StockMoveType.SALE_RETURN,
      sourceType,
      sourceId: orderId,
      sourceItemId: item.id,
    });
  }
};

export const takeOrderItemStock = (
  tx: Tx,
  orderId: string,
  item: { id: string; productId: string; productVariantId: string | null; quantity: number },
) =>
  takeStock(tx, {
    productId: item.productId,
    variantId: item.productVariantId,
    qty: item.quantity,
    type: StockMoveType.SALE,
    sourceType: "order",
    sourceId: orderId,
    sourceItemId: item.id,
  });

// Cancelling puts back what the customer still holds (returns already came back)
const releaseOrderStock = async (tx: Tx, orderId: string, items: OrderItemStock[]) => {
  const alreadyReleased = await tx.stockMovement.count({
    where: { sourceType: "order-cancel", sourceId: orderId },
  });
  if (alreadyReleased > 0) return;

  for (const item of items) {
    const qty = item.quantity - item.returnedQuantity;
    if (qty > 0) await restockItem(tx, orderId, item, qty, "order-cancel");
  }
};

// Keeps stock right when an order moves into or out of CANCELLED
export const syncOrderStockOnStatusChange = async (
  tx: Tx,
  orderId: string,
  from: OrderStatus,
  to: OrderStatus,
) => {
  if (from === to) return;

  if (to === OrderStatus.CANCELLED) {
    const items = await tx.orderItem.findMany({ where: { orderId } });
    await releaseOrderStock(tx, orderId, items);
  } else if (from === OrderStatus.CANCELLED) {
    try {
      await reverseStock(tx, "order-cancel", orderId);
    } catch (error) {
      if (error instanceof AppError) {
        throw new AppError(status.BAD_REQUEST, `Can't re-open this order. ${error.message}`);
      }
      throw error;
    }
  }
};

// Deleting an order that has not shipped returns its stock; shipped or
// delivered goods are gone, and a cancelled order was already restocked
export const releaseStockForDeletedOrder = async (
  tx: Tx,
  order: { id: string; orderStatus: OrderStatus },
) => {
  if (order.orderStatus !== OrderStatus.PENDING && order.orderStatus !== OrderStatus.CONFIRMED) {
    return;
  }
  const items = await tx.orderItem.findMany({ where: { orderId: order.id } });
  await releaseOrderStock(tx, order.id, items);
};

// Changing an item's product / variant / quantity: put the old pieces back,
// then take the new ones
export const replaceOrderItemStock = async (
  tx: Tx,
  orderId: string,
  oldItem: OrderItemStock,
  newItem: { productId: string; productVariantId: string | null; quantity: number },
) => {
  const reversed = await reverseStock(tx, "order", orderId, { sourceItemId: oldItem.id });

  if (reversed.length === 0) {
    // Placed before warehouses existed: no sale rows to undo
    await moveStock(tx, {
      productId: oldItem.productId,
      variantId: oldItem.productVariantId,
      warehouseId: await getDefaultWarehouseId(tx),
      qty: oldItem.quantity,
      type: StockMoveType.SALE_RETURN,
      sourceType: "order-edit",
      sourceId: orderId,
      sourceItemId: oldItem.id,
    });
  }

  await takeOrderItemStock(tx, orderId, { id: oldItem.id, ...newItem });
};

export const restockReturnedItem = (
  tx: Tx,
  orderId: string,
  item: { id: string; productId: string; productVariantId: string | null },
  qty: number,
) => restockItem(tx, orderId, item, qty, "order-return");
