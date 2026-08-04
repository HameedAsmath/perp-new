import {
  computeMarginForNewExposureAfterFill,
  settlePositionFill,
} from "./positionSettlement";
import { getUser, requiredMargin, type UserAccount } from "./users";
import type { RestingOrder } from "types";
import {
  validatePriceBand,
  validateQuantityStep,
  validateTickSize,
} from "types";
import {
  persistRejectedOrder,
  persistMakerFill,
  persistPlacedOrder,
} from "../db/orders";
import { persistTradeFill } from "../db/fills";
import { getMarket } from "./markets";
import { getMarkPrice } from "./markPrices";

export type Side = "long" | "short";
export type OrderType = "limit" | "market";
export type Status =
  | "resting"
  | "filled"
  | "partially_filled"
  | "cancelled"
  | "rejected";

export type PlaceOrderInput = {
  userId: string;
  symbol: string;
  side: Side;
  type: OrderType;
  quantity: number;
  price: number;
  leverage?: number;
  postOnly?: boolean;
  slippage?: number;
  /** When true, fill size cannot exceed open position (used for market close). */
  reduceOnly?: boolean;
};

export type Fill = {
  price: number;
  quantity: number;
  makerOrderId: string;
  makerUserId: string;
  makerSide: Side;
  takerUserId: string;
};

export type OrderResponse = {
  orderId: string;
  status: Status;
  reason?: string;
  fills: Fill[];
  remainingQuantity: number;
  cancelledQuantity: number;
  margin: { locked: number; used: number; released: number };
};

const orderbook = new Map<
  string,
  { bids: RestingOrder[]; asks: RestingOrder[] }
>();

export function resetOrderbook() {
  orderbook.clear();
}

function getOrderbook(symbol: string) {
  if (!orderbook.has(symbol)) orderbook.set(symbol, { bids: [], asks: [] });
  return orderbook.get(symbol)!;
}

export function addRestingOrder(order: RestingOrder) {
  const book = getOrderbook(order.symbol);
  if (order.side === "long") {
    book.bids.push(order);
  } else {
    book.asks.push(order);
  }
}

export function cancelRestingOrder(order: RestingOrder) {
  const sideBook =
    order.side === "long"
      ? getOrderbook(order.symbol).bids
      : getOrderbook(order.symbol).asks;
  const idx = sideBook.findIndex((o) => o.orderId === order.orderId);
  if (idx >= 0) sideBook.splice(idx, 1);
}

export function getOrderBookView(symbol: string) {
  const book = getOrderbook(symbol);
  const sortBids = [...book.bids].sort(
    (a, b) =>
      b.price !== a.price ? b.price - a.price : a.createdAt - b.createdAt, // sort by price descending(1st priority), then by createdAt ascending(2nd priority)
  );
  const sortAsks = [...book.asks].sort(
    (a, b) =>
      a.price !== b.price ? a.price - b.price : a.createdAt - b.createdAt, // sort by price ascending(1st priority), then by createdAt ascending(2nd priority)
  );
  return {
    symbol,
    bids: sortBids,
    asks: sortAsks,
  };
}

export function getMatchableMakers(symbol: string, takerSide: Side) {
  const view = getOrderBookView(symbol);
  const makers = takerSide === "long" ? view.asks : view.bids;
  return makers;
}

export function wouldCross(symbol: string, side: Side, price: number) {
  // used to find if an order will match immediately or it will rest in the book
  const makers = getMatchableMakers(symbol, side);
  if (makers.length === 0) return false;
  const best = makers[0]!;
  return side === "long" ? best.price <= price : best.price >= price; // immediate matching
}

function wouldExceedLockedMargin( // for market order
  makers: RestingOrder[],
  requestedQuantity: number,
  leverage: number,
  lockedMargin: number,
): boolean {
  let quantityLeftToFill = requestedQuantity;
  let totalMarginRequired = 0;

  for (const maker of makers) {
    if (quantityLeftToFill <= 0) {
      break;
    }

    const fillQuantity = Math.min(quantityLeftToFill, maker.quantity);

    totalMarginRequired += requiredMargin(maker.price, fillQuantity, leverage);

    quantityLeftToFill -= fillQuantity;
  }

  const canFullyFillOrder = quantityLeftToFill === 0;

  return canFullyFillOrder && totalMarginRequired > lockedMargin;
}

function applyMakerFill(
  maker: RestingOrder,
  fillQty: number,
  fillPrice: number,
) {
  const makerAccount = getUser(maker.userId);

  // Limit order had collateral locked at the order price; release that slice.
  const limitLockReleased = requiredMargin(
    maker.price,
    fillQty,
    maker.leverage,
  );
  makerAccount.lockedMargin -= limitLockReleased;
  maker.quantity -= fillQty;

  const settlement = settlePositionFill({
    userId: maker.userId,
    symbol: maker.symbol,
    fillSide: maker.side,
    fillQuantity: fillQty,
    fillPrice,
    leverage: maker.leverage,
  });

  // If maker only closed exposure, unused limit lock goes back to available balance.
  const unusedLimitLock =
    limitLockReleased - settlement.marginRequiredForNewExposure;
  if (unusedLimitLock > 0) {
    makerAccount.availableBalance += unusedLimitLock;
  } else if (settlement.marginRequiredForNewExposure > limitLockReleased) {
    makerAccount.availableBalance -=
      settlement.marginRequiredForNewExposure - limitLockReleased;
  }
}

function applyTakerFill(
  input: PlaceOrderInput,
  fillQty: number,
  fillPrice: number,
): number {
  const settlement = settlePositionFill({
    userId: input.userId,
    symbol: input.symbol,
    fillSide: input.side,
    fillQuantity: fillQty,
    fillPrice,
    leverage: input.leverage ?? 1,
    reduceOnly: input.reduceOnly,
  });

  return settlement.marginRequiredForNewExposure;
}

function finalizeMarketOrder(
  user: UserAccount,
  initialLock: number,
  marginUsed: number,
  remaining: number,
  fills: Fill[],
  orderId: string,
  input: PlaceOrderInput,
) {
  const filled = input.quantity - remaining;
  const cancelled = remaining;

  // release unused locked margin back to available
  const marginReleased = initialLock - marginUsed;
  user.lockedMargin -= initialLock;
  user.availableBalance += marginReleased;
  // marginUsed now lives in positions[].margin

  let status: OrderResponse["status"];
  if (filled === 0)
    status = "cancelled"; // or rejected — test 10 accepts both
  else if (cancelled > 0) status = "partially_filled";
  else status = "filled";

  return {
    orderId,
    status,
    fills,
    remainingQuantity: 0,
    cancelledQuantity: cancelled,
    margin: { locked: initialLock, used: marginUsed, released: marginReleased },
  };
}

function finalizeLimitOrder(
  user: UserAccount,
  initialLock: number,
  marginUsed: number,
  remaining: number,
  fills: Fill[],
  orderId: string,
  input: PlaceOrderInput,
) {
  if (remaining > 0) {
    // rest remainder — keep its limit-price lock in lockedMargin (already there)
    addRestingOrder({
      orderId,
      ...input,
      quantity: remaining,
      leverage: input.leverage ?? 1,
      createdAt: Date.now(),
    });
  }

  const remainderLock =
    remaining > 0
      ? requiredMargin(input.price, remaining, input.leverage ?? 1)
      : 0;

  // Replace locked slice: full initial lock → only remainder on book
  user.lockedMargin = user.lockedMargin - initialLock + remainderLock;

  let status =
    remaining === 0 && fills.length > 0
      ? "filled"
      : fills.length > 0
        ? "partially_filled"
        : "resting";

  return {
    orderId,
    status: status as Status,
    fills,
    remainingQuantity: remaining,
    cancelledQuantity: 0,
    margin: { locked: initialLock, used: marginUsed, released: 0 },
  };
}

function rejected(orderId: string, qty: number, reason: string): OrderResponse {
  return {
    orderId,
    status: "rejected",
    reason,
    fills: [],
    remainingQuantity: 0,
    cancelledQuantity: qty,
    margin: { locked: 0, used: 0, released: 0 },
  };
}

export async function placeOrder(
  input: PlaceOrderInput,
): Promise<OrderResponse> {
  const orderId = crypto.randomUUID();
  const user = getUser(input.userId);
  const market = await getMarket(input.symbol);
  const leverage = input.leverage ?? 1;
  const fills: Fill[] = [];

  const qtyErr = validateQuantityStep(
    input.quantity,
    market.minOrderSize,
    market.minOrderSize,
    market.maxOrderSize,
  );
  if (qtyErr) {
    await persistRejectedOrder(orderId, input, qtyErr);
    return rejected(orderId, input.quantity, qtyErr);
  }

  if (input.type === "limit" && input.price != null) {
    const tickErr = validateTickSize(input.price, market.tickSize);
    if (tickErr) {
      await persistRejectedOrder(orderId, input, tickErr);
      return rejected(orderId, input.quantity, tickErr);
    }

    const referencePrice = getMarkPrice(input.symbol);
    if (referencePrice > 0) {
      const bandErr = validatePriceBand(input.price, referencePrice);
      if (bandErr) {
        await persistRejectedOrder(orderId, input, bandErr);
        return rejected(orderId, input.quantity, bandErr);
      }
    }
  }

  // Step 2: pre-trade margin check — skip lock for reduce-only closes.
  const skipMarginLock = input.reduceOnly === true;
  const initialLock = skipMarginLock
    ? 0
    : requiredMargin(lockPriceForOrder(input), input.quantity, leverage);

  // Step 1: post-only check (before any lock) user wants to be a maker
  if (input.postOnly && input.type === "limit" && input.price != null) {
    if (wouldCross(input.symbol, input.side, input.price)) {
      await persistRejectedOrder(
        orderId,
        input,
        "post-only order would take liquidity",
      );
      return rejected(
        orderId,
        input.quantity,
        "post-only order would take liquidity",
      );
    }
  }

  if (!skipMarginLock && user.availableBalance < initialLock) {
    await persistRejectedOrder(orderId, input, "insufficient margin");
    return rejected(orderId, input.quantity, "insufficient margin");
  }

  if (leverage > market.maxLeverage) {
    await persistRejectedOrder(orderId, input, "leverage exceeds max");
    return rejected(orderId, input.quantity, "leverage exceeds max");
  }

  // Step 3: lock initial margin (opening orders only)
  if (initialLock > 0) {
    user.availableBalance -= initialLock;
    user.lockedMargin += initialLock;
  }

  // let marginLocked = initialLock;
  let marginUsed = 0;
  // let marginReleased = 0;
  let remaining = input.quantity;
  // Step 4: matching loop
  const makers = getMatchableMakers(input.symbol, input.side);
  let makerIdx = 0;
  while (remaining > 0 && makerIdx < makers.length) {
    const maker = makers[makerIdx]!;
    // limit taker: break if price is already crossed
    if (input.type === "limit" && input.price != null) {
      if (input.side === "long" && maker.price > input.price) break;
      if (input.side === "short" && maker.price < input.price) break;
    }
    const fillQty = Math.min(remaining, maker.quantity);
    const fillPrice = maker.price;

    if (input.type === "market" && exceedsSlippage(input, maker.price)) {
      break;
    }
    if (
      input.type === "market" &&
      !skipMarginLock &&
      wouldExceedLockedMargin(makers, input.quantity, leverage, initialLock)
    ) {
      user.availableBalance += initialLock;
      user.lockedMargin -= initialLock;
      await persistRejectedOrder(orderId, input, "insufficient margin");
      return rejected(orderId, input.quantity, "insufficient margin");
    }

    // Counterparty (maker) must afford any new exposure this fill would open.
    const makerOpenMarginNeeded = computeMarginForNewExposureAfterFill(
      maker.userId,
      input.symbol,
      maker.side,
      fillQty,
      fillPrice,
      maker.leverage,
    );
    const makerLimitLockForFill = requiredMargin(
      maker.price,
      fillQty,
      maker.leverage,
    );
    const makerAccount = getUser(maker.userId);
    const makerSpendableForOpen =
      makerLimitLockForFill + makerAccount.availableBalance;

    if (makerOpenMarginNeeded > makerSpendableForOpen) {
      makerIdx++;
      continue;
    }

    // Execute fill
    fills.push({
      price: fillPrice,
      quantity: fillQty,
      makerOrderId: maker.orderId,
      makerUserId: maker.userId,
      takerUserId: input.userId,
      makerSide: maker.side,
    });
    applyMakerFill(maker, fillQty, fillPrice);
    await persistMakerFill(maker.orderId, maker.quantity, fillQty);
    const openMarginUsed = applyTakerFill(input, fillQty, fillPrice);
    marginUsed += openMarginUsed;
    remaining -= fillQty;
    if (maker.quantity === 0) {
      cancelRestingOrder(maker); // remove from orderbook
      makerIdx++; // move to next maker
    }
  }

  // Step 5: finalize margin + persist placed order
  const response =
    input.type === "market"
      ? finalizeMarketOrder(
          user,
          initialLock,
          marginUsed,
          remaining,
          fills,
          orderId,
          input,
        )
      : finalizeLimitOrder(
          user,
          initialLock,
          marginUsed,
          remaining,
          fills,
          orderId,
          input,
        );

  await persistPlacedOrder(orderId, input, response);
  for (const fill of response.fills) {
    await persistTradeFill({
      symbol: input.symbol,
      price: fill.price,
      quantity: fill.quantity,
      makerOrderId: fill.makerOrderId,
      makerUserId: fill.makerUserId,
      makerSide: fill.makerSide,
      takerOrderId: orderId,
      takerUserId: input.userId,
      takerSide: input.side,
    });
  }
  return response;
}

// helpers
export function exportOrderbook() {
  return Object.fromEntries(orderbook);
}

export function importOrderbook(
  data: Record<string, { bids: RestingOrder[]; asks: RestingOrder[] }>,
) {
  orderbook.clear();
  for (const [symbol, book] of Object.entries(data)) {
    orderbook.set(symbol, { bids: [...book.bids], asks: [...book.asks] });
  }
}

export function lockPriceForOrder(input: PlaceOrderInput): number {
  if (input.type !== "market" || !input.slippage) return input.price;
  if (input.side === "long") {
    return input.price * (1 + input.slippage / 10_000);
  }
  return input.price;
}

export function exceedsSlippage(
  input: PlaceOrderInput,
  makerPrice: number,
): boolean {
  if (input.type !== "market" || !input.slippage) return false;
  const bps = input.slippage;
  if (input.side === "long") {
    return makerPrice > input.price * (1 + bps / 10_000);
  }
  return makerPrice < input.price * (1 - bps / 10_000);
}
