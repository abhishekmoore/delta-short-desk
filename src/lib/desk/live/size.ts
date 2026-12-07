import { DELTA_INDIA_INR_PER_USD } from "./fx.ts";

/** Isolated margin is 5% of available INR. Profits do not raise this percent. */
export const MARGIN_FRACTION = 0.05;
/** Leave at least this much of available INR untouched. */
export const RESERVE_FRACTION = 0.2;
/** New entries stop after this loss versus the available balance captured at arm time. */
export const DAILY_LOSS_FRACTION = 0.03;
export const LIVE_LEVERAGE_CAP = 2;

export function marginBudget(availableInr: number): number {
  if (!(availableInr > 0)) return 0;
  return availableInr * MARGIN_FRACTION;
}

/**
 * Live leverage never follows the product's advertised default (often 100–200).
 * The hard ceiling is 2. LIVE_MAX_LEVERAGE can only lower it.
 */
export function liveLeverage(input: { configuredCap: number; exchangeCap: number }): number {
  const configured = Number.isFinite(input.configuredCap) ? Math.floor(input.configuredCap) : LIVE_LEVERAGE_CAP;
  const exchange = Number.isFinite(input.exchangeCap) ? Math.floor(input.exchangeCap) : 1;
  return Math.max(1, Math.min(LIVE_LEVERAGE_CAP, configured, Math.max(1, exchange)));
}

export type SizeResult = {
  qty: number;
  leverage: number;
  /** Collateral locked at the chosen leverage. This is not the stop loss. */
  marginInr: number;
  notionalInr: number;
  feesInr: number;
  fundingInr: number;
  reserveInr: number;
  /** Price gap to the stop, plus both-side fees, plus adverse funding. Smaller than margin at 2x. */
  priceRiskInr: number;
  plannedLossInr: number;
};

/**
 * One isolated short. Notional INR = qty × USD price × contract value × 85.
 * Margin INR = that notional / leverage, and it must stay inside 5% of available INR.
 */
export function sizeIsolatedShort(input: {
  availableInr: number;
  leverage: number;
  entryUsd: number;
  stopUsd: number;
  contractValue: number;
  feeRate: number;
  fundingRate: number;
  minQty: number;
  maxQty: number | null;
  riskApprovedQty: number;
}): SizeResult | { error: string } {
  if (!(input.availableInr > 0)) return { error: "Available INR balance is zero." };
  if (!(input.entryUsd > 0) || !(input.contractValue > 0)) {
    return { error: "Missing price or contract value." };
  }
  if (!(input.stopUsd > input.entryUsd)) return { error: "Stop must be above the short entry." };
  const leverage = Math.max(1, Math.floor(input.leverage));
  const feeRate = Math.max(0, input.feeRate);
  const fundingPaid = Math.max(0, input.fundingRate);
  const burden = 1 + (feeRate * 2 + fundingPaid) * leverage;
  const marginInr = marginBudget(input.availableInr) / burden;
  const notionalInr = marginInr * leverage;
  const inrPerContract = input.entryUsd * input.contractValue * DELTA_INDIA_INR_PER_USD;
  const rawQty = Math.floor(notionalInr / inrPerContract);
  const capped = Math.min(rawQty, Math.floor(input.riskApprovedQty), input.maxQty ?? rawQty);
  if (capped < input.minQty) {
    return { error: "5% isolated margin cannot fund the minimum order without exceeding the cap." };
  }
  const qty = capped;
  const filledNotional = qty * inrPerContract;
  const filledMargin = filledNotional / leverage;
  if (filledMargin > input.availableInr * MARGIN_FRACTION + 1e-6) {
    return { error: "Sized margin exceeds 5% of available INR." };
  }
  const feesInr = feeRate * filledNotional * 2;
  const fundingInr = fundingPaid * filledNotional;
  const priceRiskInr = qty * input.contractValue * (input.stopUsd - input.entryUsd) * DELTA_INDIA_INR_PER_USD;
  const plannedLossInr = priceRiskInr + feesInr + fundingInr;
  const reserveInr = input.availableInr - filledMargin - feesInr - fundingInr;
  if (reserveInr < input.availableInr * RESERVE_FRACTION) {
    return { error: "Trade would leave less than the 20% available reserve." };
  }
  return {
    qty,
    leverage,
    marginInr: filledMargin,
    notionalInr: filledNotional,
    feesInr,
    fundingInr,
    reserveInr,
    priceRiskInr,
    plannedLossInr,
  };
}

/**
 * Position schema fields realized_pnl and unrealized_pnl do not state a unit
 * (swagger: "Net realized pnl since the position was opened" and "Unrealized
 * pnl on the open position, marked to the current mark price"). They are not
 * a daily-loss input.
 *
 * The entry gate uses the INR wallet total captured at arm time. Delta India
 * keeps balances in INR, and realisation of PnL is in INR, at the fixed rate
 * of 85. Isolated margin sitting in the lock is not a loss: available balance
 * is not the field that is compared.
 * https://guides.delta.exchange/delta-exchange-india-user-guide/account-setup/usd-inr-rate
 *
 * An open short can also be marked with the vanilla identity
 * pnl = signed_size * contract_value * (mark - entry), in the USD quote, times 85.
 * That figure is an alert only. If mark or contract value is missing, the open
 * loss is unmeasured and is not replaced with the unlabeled API fields.
 */
export type DailyLoss =
  | { measured: true; breached: boolean; lossInr: number; limitInr: number; source: "inr-wallet-total" }
  | { measured: false; reason: string };

export function measureDailyLoss(input: {
  armedAvailableInr: number;
  armedTotalInr: number | null;
  currentTotalInr: number | null;
}): DailyLoss {
  if (!(input.armedAvailableInr > 0)) {
    return {
      measured: false,
      reason: "Armed available INR is missing. New entries stay off until the 3% loss limit can be measured.",
    };
  }
  if (input.armedTotalInr == null || !(input.armedTotalInr > 0) || input.currentTotalInr == null || !Number.isFinite(input.currentTotalInr) || input.currentTotalInr < 0) {
    return {
      measured: false,
      reason: "Wallet total INR was not captured at arm time or now. Position pnl fields are not used. New entries stay off.",
    };
  }
  const limitInr = input.armedAvailableInr * DAILY_LOSS_FRACTION;
  const lossInr = Math.max(0, input.armedTotalInr - input.currentTotalInr);
  return { measured: true, breached: lossInr >= limitInr - 1e-9, lossInr, limitInr, source: "inr-wallet-total" };
}

/** USD-quote vanilla pnl converted at 85. Null when the inputs are not on the position. */
export function vanillaOpenPnlInr(input: {
  size: number;
  contractValue: number | null;
  entryUsd: number | null;
  markUsd: number | null;
}): number | null {
  if (!Number.isFinite(input.size) || input.size === 0) return 0;
  if (input.contractValue == null || !(input.contractValue > 0)) return null;
  if (input.entryUsd == null || !(input.entryUsd > 0)) return null;
  if (input.markUsd == null || !(input.markUsd > 0)) return null;
  return input.size * input.contractValue * (input.markUsd - input.entryUsd) * DELTA_INDIA_INR_PER_USD;
}

