import type { OrderResponse, PlaceOrderInput } from "../state/orderbook";
import {
  closingOrderSide,
  closeOpenPositionRealizingUnrealized,
} from "../state/positionSettlement";
import { getOpenPosition } from "../state/positions";
import { getMarkPrice } from "../state/markPrices";
import { getUser } from "../state/users";
import { persistPlacedOrder, persistRejectedOrder } from "../db/orders";
import { persistCloseFill } from "../db/fills";

/**
 * Close: add current uPnL to realizedPnl and margin to available balance.
 * Does not read or match the order book.
 */
export async function closePositionByMarket(
  userId: string,
  symbol: string,
  _slippageBps?: number,
): Promise<OrderResponse> {
  const orderId = crypto.randomUUID();
  const openPosition = getOpenPosition(userId, symbol);

  if (!openPosition) {
    await persistRejectedOrder(
      orderId,
      {
        userId,
        symbol,
        side: "long",
        type: "market",
        quantity: 0,
        price: 0,
      },
      "no open position to close",
    );
    return {
      orderId,
      status: "rejected",
      reason: "no open position to close",
      fills: [],
      remainingQuantity: 0,
      cancelledQuantity: 0,
      margin: { locked: 0, used: 0, released: 0 },
    };
  }

  getUser(userId);

  const exitSide = closingOrderSide(openPosition.side);
  const quantity = openPosition.quantity;
  const recordPrice = getMarkPrice(symbol);

  const settlement = closeOpenPositionRealizingUnrealized(userId, symbol);

  const closeOrderInput: PlaceOrderInput = {
    userId,
    symbol,
    side: exitSide,
    type: "market",
    quantity,
    price: recordPrice,
    leverage: openPosition.leverage,
    reduceOnly: true,
  };

  const response: OrderResponse = {
    orderId,
    status: "filled",
    fills: [
      {
        price: recordPrice,
        quantity,
        makerOrderId: "internal-close",
        makerUserId: "system",
        makerSide: exitSide === "long" ? "short" : "long",
        takerUserId: userId,
      },
    ],
    remainingQuantity: 0,
    cancelledQuantity: 0,
    margin: {
      locked: 0,
      used: 0,
      released: settlement.marginReturned,
    },
  };

  await persistPlacedOrder(orderId, closeOrderInput, response);
  await persistCloseFill({
    orderId,
    userId,
    symbol,
    side: exitSide,
    quantity,
    price: recordPrice,
  });

  return response;
}
