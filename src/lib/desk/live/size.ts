import { DELTA_INDIA_INR_PER_USD } from "./fx.ts";
import { DEFAULT_CONFIG } from "../types.ts";
import { LOSS_GUARD_UNAVAILABLE, type LedgerTotals } from "./ledger.ts";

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
 * Position realized_pnl and unrealized_pnl do not state a unit in the swagger.
 * They are not added.
 *
 * Realised loss is the signed sum of described trading ledger rows
 * (commission, funding, settlement, liquidation fee, rebates, and fill
 * appropriation). cashflow is a generic wallet credit or debit, and revert
 * does not name the prior row. Those two make the guard unavailable. They
 * are not counted as zero and they are not counted as trading loss.
 * A row counts only when asset_symbol is the string INR for the selected
 * INR wallet, or when its asset_id matches that wallet and it has no symbol.
 * Any other asset, a non-string symbol, or a USD wallet makes the guard
 * unavailable. USD amounts are not multiplied by 85.
 * External rows (deposits, withdrawals, transfers, bonuses) are not trading loss.
 * They still have to appear in the ledger so the wallet balance can be reconciled.
 *
 * Open loss is signed_size * contract_value * (mark - entry) * 85.
 * Fees and funding are not inside that formula. They are ledger rows.
 * Wallet balance is not added on top. If the balance movement does not match
 * the full ledger sum, within 0.01 INR, the guard is unavailable. That is how
 * a marked-to-market balance, or a missing row, fails closed instead of
 * double-counting.
 *
 * A stop can gap, a close can be rejected, and an unreadable book sends no
 * close. ₹500 is not a maximum loss.
 */
export const WALLET_LEDGER_TOLERANCE_INR = 0.01;

export type DailyLoss =
  | {
      measured: true;
      breached: boolean;
      lossInr: number;
      limitInr: number;
      source: "trading-ledger-plus-mark" | "open-mark";
      guard: "active";
    }
  | { measured: false; reason: string; guard: "unavailable" };

export function measureDailyLoss(input: {
  armedAvailableInr: number;
  armedTotalInr: number | null;
  currentTotalInr: number | null;
  /** Current open-position mark PnL in INR. Null means it cannot be measured. 0 is flat. */
  openPnlInr: number | null;
  ledger: LedgerTotals | { complete: false; reason: string };
}): DailyLoss {
  if (!(input.armedAvailableInr > 0)) {
    return {
      measured: false,
      guard: "unavailable",
      reason: `Armed available INR is missing. ${LOSS_GUARD_UNAVAILABLE}`,
    };
  }
  const openKnown = input.openPnlInr != null && Number.isFinite(input.openPnlInr);
  const openLossInr = openKnown ? Math.max(0, -(input.openPnlInr as number)) : null;
  const markBreach = openLossInr != null && openLossInr >= TRIAL_LOSS_CAP_INR - 1e-9;
  if (!input.ledger.complete) {
    if (markBreach && openLossInr != null) {
      return {
        measured: true,
        breached: true,
        lossInr: openLossInr,
        limitInr: TRIAL_LOSS_CAP_INR,
        source: "open-mark",
        guard: "active",
      };
    }
    return { measured: false, guard: "unavailable", reason: input.ledger.reason };
  }
  if (!openKnown) {
    return {
      measured: false,
      guard: "unavailable",
      reason: `Open-position mark-to-market P&L is unavailable. Position realized_pnl and unrealized_pnl were not used. ${LOSS_GUARD_UNAVAILABLE}`,
    };
  }
  if (
    input.armedTotalInr == null ||
    !(input.armedTotalInr > 0) ||
    input.currentTotalInr == null ||
    !Number.isFinite(input.currentTotalInr) ||
    input.currentTotalInr < 0
  ) {
    if (markBreach && openLossInr != null) {
      return {
        measured: true,
        breached: true,
        lossInr: openLossInr,
        limitInr: TRIAL_LOSS_CAP_INR,
        source: "open-mark",
        guard: "active",
      };
    }
    return {
      measured: false,
      guard: "unavailable",
      reason: `Wallet total INR was not captured at arm time or now. Position pnl fields are not used. ${LOSS_GUARD_UNAVAILABLE}`,
    };
  }
  const explained = input.currentTotalInr - input.armedTotalInr;
  if (Math.abs(explained - input.ledger.signedSumInr) > WALLET_LEDGER_TOLERANCE_INR) {
    if (markBreach && openLossInr != null) {
      return {
        measured: true,
        breached: true,
        lossInr: openLossInr,
        limitInr: TRIAL_LOSS_CAP_INR,
        source: "open-mark",
        guard: "active",
      };
    }
    return {
      measured: false,
      guard: "unavailable",
      reason: `Wallet balance movement does not match the ledger, so unrealized PnL was not added to the balance. ${LOSS_GUARD_UNAVAILABLE}`,
    };
  }
  const realisedTradingLossInr = Math.max(0, -input.ledger.tradingInr);
  const lossInr = realisedTradingLossInr + (openLossInr ?? 0);
  return {
    measured: true,
    breached: lossInr >= TRIAL_LOSS_CAP_INR - 1e-9,
    lossInr,
    limitInr: TRIAL_LOSS_CAP_INR,
    source: "trading-ledger-plus-mark",
    guard: "active",
  };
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

