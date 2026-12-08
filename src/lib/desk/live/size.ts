import { DELTA_INDIA_INR_PER_USD } from "./fx.ts";
import { DEFAULT_CONFIG } from "../types.ts";

/** Isolated margin is 5% of available INR. Profits do not raise this percent. */
export const MARGIN_FRACTION = 0.05;
/** Leave at least this much of available INR untouched. */
export const RESERVE_FRACTION = 0.2;
/**
 * Open-mark alert only. Not the trial loss cap.
 * The trial cap is the fixed TRIAL_LOSS_CAP_INR below.
 */
export const DAILY_LOSS_FRACTION = 0.03;
/**
 * Cumulative loss for the armed hour, in INR, independent of wallet size.
 * Reaching it blocks new entries and starts the existing reduce-only exit.
 * It is not a guarantee. A stop can gap, a close can be rejected, and an
 * unreadable book sends no close, so the loss can exceed this figure.
 */
export const TRIAL_LOSS_CAP_INR = 500;
export const LIVE_LEVERAGE_CAP = 5;

function fractionOk(value: number): boolean {
  return Number.isFinite(value) && value > 0 && value <= 1;
}

/**
 * Hard per-trade planned-loss cap in INR.
 * The fraction is the existing paper trade cap (maxRiskFrac). The base is the
 * available INR captured at arm, not paper equity and not a new amount.
 * Null means the limit cannot be enforced.
 */
export function enforcedTradeLossCapInr(
  armedAvailableInr: number,
  tradeLossFraction = DEFAULT_CONFIG.maxRiskFrac,
): number | null {
  if (!Number.isFinite(DELTA_INDIA_INR_PER_USD) || !(DELTA_INDIA_INR_PER_USD > 0)) return null;
  if (!fractionOk(tradeLossFraction)) return null;
  if (!Number.isFinite(armedAvailableInr) || !(armedAvailableInr > 0)) return null;
  return armedAvailableInr * tradeLossFraction;
}

/** Arm-time check. Missing or invalid INR limits refuse the arm. No order is sent here. */
export function liveRiskSnapshot(input: {
  availableInr: number | null;
  totalInr: number | null;
}): { tradeLossCapInr: number; trialLossCapInr: number } | { error: string } {
  const available = input.availableInr;
  const cap = available == null ? null : enforcedTradeLossCapInr(available);
  if (available == null || !(available > 0) || cap == null) {
    return { error: "Trade loss limit cannot be enforced. Nothing was sent." };
  }
  if (!Number.isFinite(TRIAL_LOSS_CAP_INR) || !(TRIAL_LOSS_CAP_INR > 0)) {
    return { error: "Trial loss limit is missing or invalid. Nothing was sent." };
  }
  if (input.totalInr == null || !Number.isFinite(input.totalInr) || !(input.totalInr > 0)) {
    return { error: "Trial loss limit cannot be enforced. Armed wallet total INR is missing. Nothing was sent." };
  }
  return { tradeLossCapInr: cap, trialLossCapInr: TRIAL_LOSS_CAP_INR };
}

export function marginBudget(availableInr: number): number {
  if (!(availableInr > 0)) return 0;
  return availableInr * MARGIN_FRACTION;
}

/**
 * Live leverage never follows the product's advertised default (often 100–200).
 * The hard ceiling is 5. The configured default is 3; LIVE_MAX_LEVERAGE can only lower it.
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
  /** Price gap to the stop, plus both-side fees, plus adverse funding. Smaller than margin at the selected leverage. */
  priceRiskInr: number;
  plannedLossInr: number;
};

/**
 * One isolated short. Notional INR = qty × USD price × contract value × 85.
 * Margin INR = that notional / leverage, and it must stay inside 5% of available INR.
 */
export function sizeIsolatedShort(input: {
  availableInr: number;
  /** Available INR captured at arm. The planned-loss cap does not grow if the wallet grows. */
  armedAvailableInr: number;
  leverage: number;
  entryUsd: number;
  stopUsd: number;
  contractValue: number;
  feeRate: number;
  fundingRate: number;
  minQty: number;
  maxQty: number | null;
  riskApprovedQty: number;
  /** INR still inside the fixed trial cap. The per-trade cap cannot exceed this. */
  remainingTrialInr: number;
}): SizeResult | { error: string } {
  const tradeCapInr = enforcedTradeLossCapInr(input.armedAvailableInr);
  if (tradeCapInr == null) return { error: "Trade loss limit cannot be enforced. No order was sent." };
  if (!Number.isFinite(input.remainingTrialInr) || input.remainingTrialInr < 0) {
    return { error: "Remaining trial risk budget cannot be measured. No order was sent." };
  }
  if (!(input.remainingTrialInr > 0)) {
    return { error: "Trial loss budget is exhausted. No order was sent." };
  }
  const lossCapInr = Math.min(tradeCapInr, input.remainingTrialInr);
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
  const priceRiskPer = input.contractValue * (input.stopUsd - input.entryUsd) * DELTA_INDIA_INR_PER_USD;
  const lossPer = priceRiskPer + feeRate * inrPerContract * 2 + fundingPaid * inrPerContract;
  if (!(lossPer > 0) || !Number.isFinite(lossPer)) {
    return { error: "Planned loss per contract cannot be measured. No order was sent." };
  }
  const lossQty = Math.floor((lossCapInr + 1e-9) / lossPer);
  const rawQty = Math.floor(notionalInr / inrPerContract);
  const marginQty = Math.min(rawQty, Math.floor(input.riskApprovedQty), input.maxQty ?? rawQty);
  if (lossQty < input.minQty) {
    return {
      error:
        input.remainingTrialInr < tradeCapInr
          ? "One contract would exceed the remaining trial budget. No order was sent."
          : "One contract would exceed the INR planned-loss cap. No order was sent.",
    };
  }
  if (marginQty < input.minQty) {
    return { error: "5% isolated margin cannot fund the minimum order without exceeding the cap." };
  }
  const qty = Math.min(marginQty, lossQty);
  const filledNotional = qty * inrPerContract;
  const filledMargin = filledNotional / leverage;
  if (filledMargin > input.availableInr * MARGIN_FRACTION + 1e-6) {
    return { error: "Sized margin exceeds 5% of available INR." };
  }
  const feesInr = feeRate * filledNotional * 2;
  const fundingInr = fundingPaid * filledNotional;
  const priceRiskInr = qty * priceRiskPer;
  const plannedLossInr = priceRiskInr + feesInr + fundingInr;
  if (!(plannedLossInr <= lossCapInr + 1e-6)) {
    return { error: "Planned loss exceeds the INR cap. No order was sent." };
  }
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
 * An open short is marked with the vanilla identity
 * pnl = signed_size * contract_value * (mark - entry), in the USD quote, times 85.
 * Negative open PnL is added to the realised wallet drawdown for the fixed trial
 * loss cap. If mark or contract value is missing, the loss is unmeasured and the
 * trial gate fails closed; unlabeled API PnL fields are not substituted.
 */
export type DailyLoss =
  | { measured: true; breached: boolean; lossInr: number; limitInr: number; source: "inr-wallet-total" }
  | { measured: false; reason: string };

export function measureDailyLoss(input: {
  armedAvailableInr: number;
  armedTotalInr: number | null;
  currentTotalInr: number | null;
  /** Sum of current open-position mark-to-market P&L in INR; null means unmeasurable. */
  openPnlInr: number | null;
}): DailyLoss {
  if (!(input.armedAvailableInr > 0)) {
    return {
      measured: false,
      reason: "Armed available INR is missing. New entries stay off until the trial loss limit can be measured.",
    };
  }
  if (input.armedTotalInr == null || !(input.armedTotalInr > 0) || input.currentTotalInr == null || !Number.isFinite(input.currentTotalInr) || input.currentTotalInr < 0) {
    return {
      measured: false,
      reason: "Wallet total INR was not captured at arm time or now. Position pnl fields are not used. New entries stay off.",
    };
  }
  if (input.openPnlInr == null || !Number.isFinite(input.openPnlInr)) {
    return {
      measured: false,
      reason: "Open-position mark-to-market P&L is unavailable. No new entry is permitted until it can be measured.",
    };
  }
  const limitInr = TRIAL_LOSS_CAP_INR;
  // Wallet-total drawdown captures realised losses; open mark-to-market P&L
  // captures the still-unrealised component. Profits do not replenish the cap.
  const realisedWalletLossInr = Math.max(0, input.armedTotalInr - input.currentTotalInr);
  const openLossInr = Math.max(0, -input.openPnlInr);
  const lossInr = realisedWalletLossInr + openLossInr;
  return { measured: true, breached: lossInr >= limitInr - 1e-9, lossInr, limitInr, source: "inr-wallet-total" };
}

/** USD-quote vanilla PnL converted at 85. Null when any required position input is missing. */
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

