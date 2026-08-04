import type { Position, OrderSide } from "types";
import { getUser, requiredMargin } from "./users";
import {
  getOpenPosition,
  openOrAddPosition,
  removePosition,
  computeUnrealizedPnl,
} from "./positions";

type Side = OrderSide;

/** Outcome of applying one trade fill against a user's open position (if any). */
export type PositionSettlementResult = {
  /** Size of the existing position that was closed by this fill. */
  closedQuantity: number;
  /** Realized profit/loss from the closed slice (already credited to the wallet). */
  realizedPnl: number;
  /**
   * Collateral that must move into a new / larger position after this fill.
   * Zero when the fill only reduced or closed exposure (reduce-only close).
   */
  marginRequiredForNewExposure: number;
};

/**
 * Realized PnL for closing part of a position at `exitPrice`.
 * Long profits when exit > entry; short profits when exit < entry.
 */
export function calculateRealizedPnl(
  position: Position,
  quantityToClose: number,
  exitPrice: number,
): number {
  if (position.side === "long") {
    return (exitPrice - position.averageEntryPrice) * quantityToClose;
  }
  return (position.averageEntryPrice - exitPrice) * quantityToClose;
}

/**
 * How much margin a fill would need for **new** exposure (ignoring wallet updates).
 * Used to verify the counterparty (maker) can afford to open after reducing the opposite side.
 */
export function computeMarginForNewExposureAfterFill(
  userId: string,
  symbol: string,
  fillSide: Side,
  fillQuantity: number,
  fillPrice: number,
  leverage: number,
): number {
  const existingPosition = getOpenPosition(userId, symbol);

  // No position or same direction → entire fill opens/adds exposure.
  if (!existingPosition || existingPosition.side === fillSide) {
    return requiredMargin(fillPrice, fillQuantity, leverage);
  }

  // Opposite direction → close first, then maybe flip the remainder.
  const quantityClosed = Math.min(fillQuantity, existingPosition.quantity);
  const quantityFlipped = fillQuantity - quantityClosed;
  if (quantityFlipped <= 0) return 0;

  return requiredMargin(fillPrice, quantityFlipped, leverage);
}

/**
 * Apply a trade fill to a user's position and wallet.
 *
 * - Closing: returns locked position margin + realized PnL to `availableBalance`.
 * - Opening: records new margin inside the position (caller moves collateral into it).
 * - Reduce-only: refuses to open a flip if the fill size exceeds the open position.
 */
export function settlePositionFill(input: {
  userId: string;
  symbol: string;
  fillSide: Side;
  fillQuantity: number;
  fillPrice: number;
  leverage: number;
  reduceOnly?: boolean;
}): PositionSettlementResult {
  const {
    userId,
    symbol,
    fillSide,
    fillQuantity,
    fillPrice,
    leverage,
    reduceOnly = false,
  } = input;

  const userAccount = getUser(userId);
  const existingPosition = getOpenPosition(userId, symbol);

  let remainingFillQuantity = fillQuantity;
  let closedQuantity = 0;
  let totalRealizedPnl = 0;

  // ── Step 1: close opposite-side exposure first ──────────────────────────
  if (existingPosition && existingPosition.side !== fillSide) {
    const quantityToClose = Math.min(
      remainingFillQuantity,
      existingPosition.quantity,
    );

    // Pro-rata share of collateral backing the closed contracts.
    const marginReturnedToWallet =
      (existingPosition.margin / existingPosition.quantity) * quantityToClose;

    const realizedPnl = calculateRealizedPnl(
      existingPosition,
      quantityToClose,
      fillPrice,
    );

    // Winner receives margin + profit; loser gets margin minus loss (can be negative PnL).
    userAccount.availableBalance += marginReturnedToWallet + realizedPnl;
    userAccount.realizedPnl += realizedPnl;

    closedQuantity = quantityToClose;
    totalRealizedPnl = realizedPnl;
    remainingFillQuantity -= quantityToClose;

    existingPosition.quantity -= quantityToClose;
    existingPosition.margin -= marginReturnedToWallet;

    if (existingPosition.quantity <= 0) {
      removePosition(userId, symbol);
    }
  }

  // ── Step 2: open or add same-side exposure for any leftover fill size ───
  let marginRequiredForNewExposure = 0;

  if (remainingFillQuantity > 0) {
    if (reduceOnly) {
      throw new Error(
        "reduce-only close cannot open new exposure beyond position size",
      );
    }

    marginRequiredForNewExposure = requiredMargin(
      fillPrice,
      remainingFillQuantity,
      leverage,
    );

    openOrAddPosition(
      userId,
      symbol,
      fillSide,
      remainingFillQuantity,
      fillPrice,
      marginRequiredForNewExposure,
      leverage,
    );
  }

  return {
    closedQuantity,
    realizedPnl: totalRealizedPnl,
    marginRequiredForNewExposure,
  };
}

/** Opposite order side used to exit a position (long → short sell, short → long buy). */
export function closingOrderSide(positionSide: Side): Side {
  return positionSide === "long" ? "short" : "long";
}

export type ClosePositionResult = {
  realizedPnl: number;
  marginReturned: number;
  quantityClosed: number;
};

/**
 * Close by realizing the current uPnL (mark-based) and returning margin.
 * No order book lookup or matching.
 */
export function closeOpenPositionRealizingUnrealized(
  userId: string,
  symbol: string,
): ClosePositionResult {
  const position = getOpenPosition(userId, symbol);
  if (!position) {
    throw new Error("no open position to close");
  }

  const userAccount = getUser(userId);
  const quantityClosed = position.quantity;
  const marginReturned = position.margin;
  const realizedPnl = computeUnrealizedPnl(position);

  userAccount.availableBalance += marginReturned + realizedPnl;
  userAccount.realizedPnl += realizedPnl;
  removePosition(userId, symbol);

  return {
    realizedPnl,
    marginReturned,
    quantityClosed,
  };
}
