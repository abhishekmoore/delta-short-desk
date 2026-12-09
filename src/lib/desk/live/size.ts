import { LOSS_GUARD_UNAVAILABLE, type LedgerTotals } from "./ledger.ts";
import { LIVE_RISK_CEILINGS, feeAndFundingUsable, type LiveRiskPolicy, type SizingLimits } from "./risk-policy.ts";

function fractionOk(value: number): boolean {
  return Number.isFinite(value) && value > 0 && value <= 1;
}

/**
 * Per-trade planned-loss cap in INR from the configured fraction.
 * Null means the limit cannot be enforced. There is no fallback fraction.
 */
export function enforcedTradeLossCapInr(armedAvailableInr: number, tradeLossFraction: number, inrPerUsd: number): number | null {
  if (!Number.isFinite(inrPerUsd) || !(inrPerUsd > 0)) return null;
  if (!fractionOk(tradeLossFraction)) return null;
  if (tradeLossFraction > LIVE_RISK_CEILINGS.perTradeRiskFrac) return null;
  if (!Number.isFinite(armedAvailableInr) || !(armedAvailableInr > 0)) return null;
  return armedAvailableInr * tradeLossFraction;
}

/** Arm-time check. A missing policy or an invalid wallet refuses the arm. No order is sent here. */
export function liveRiskSnapshot(input: {
  availableInr: number | null;
  totalInr: number | null;
  policy: LiveRiskPolicy | null;
}): { tradeLossCapInr: number; trialLossCapInr: number } | { error: string } {
  if (!input.policy) return { error: "Risk policy is not configured. Nothing was sent." };
  const available = input.availableInr;
  const cap = available == null ? null : enforcedTradeLossCapInr(available, input.policy.perTradeRiskFrac, input.policy.inrPerUsd);
  if (available == null || !(available > 0) || cap == null) {
    return { error: "Trade loss limit cannot be enforced. Nothing was sent." };
  }
  if (!Number.isFinite(input.policy.dailyLossInr) || !(input.policy.dailyLossInr > 0)) {
    return { error: "Configured loss limit is missing or invalid. Nothing was sent." };
  }
  if (input.totalInr == null || !Number.isFinite(input.totalInr) || !(input.totalInr > 0)) {
    return { error: "Trial loss limit cannot be enforced. Armed wallet total INR is missing. Nothing was sent." };
  }
  return { tradeLossCapInr: cap, trialLossCapInr: input.policy.dailyLossInr };
}

export function marginBudget(availableInr: number, marginFraction: number): number {
  if (!(availableInr > 0)) return 0;
  if (!fractionOk(marginFraction) || marginFraction > LIVE_RISK_CEILINGS.marginFraction) return 0;
  return availableInr * marginFraction;
}

/**
 * Live leverage never follows the product's advertised default.
 * A configured cap above the hard ceiling is refused, not clamped up to that ceiling.
 */
export function liveLeverage(input: { configuredCap: number; exchangeCap: number; ceiling: number }): number | null {
  if (!Number.isInteger(input.ceiling) || input.ceiling < 1 || input.ceiling > LIVE_RISK_CEILINGS.leverageCap) return null;
  if (!Number.isFinite(input.configuredCap) || input.configuredCap < 1 || input.configuredCap > input.ceiling) return null;
  const exchange = Number.isFinite(input.exchangeCap) ? Math.floor(input.exchangeCap) : 0;
  if (exchange < 1) return null;
  return Math.max(1, Math.min(Math.floor(input.configuredCap), exchange, input.ceiling));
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
 * One isolated short. Notional INR = qty × USD price × contract value × the configured INR per USD.
 * Margin INR = that notional / leverage, and it must stay inside the configured fraction of available INR.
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
  /** INR still inside the configured loss cap. The per-trade cap cannot exceed this. */
  remainingTrialInr: number;
  limits: SizingLimits;
}): SizeResult | { error: string } {
  const { marginFraction, reserveFraction, perTradeRiskFrac, inrPerUsd } = input.limits;
  const tradeCapInr = enforcedTradeLossCapInr(input.armedAvailableInr, perTradeRiskFrac, inrPerUsd);
  if (tradeCapInr == null) return { error: "Trade loss limit cannot be enforced. No order was sent." };
  if (!fractionOk(marginFraction) || marginFraction > LIVE_RISK_CEILINGS.marginFraction) {
    return { error: "Margin fraction is missing or above the hard ceiling. No order was sent." };
  }
  if (!Number.isFinite(reserveFraction) || reserveFraction < LIVE_RISK_CEILINGS.reserveFractionMin) {
    return { error: "Reserve fraction is missing or below the hard floor. No order was sent." };
  }
  if (!Number.isFinite(input.remainingTrialInr) || input.remainingTrialInr < 0) {
    return { error: "Remaining loss budget cannot be measured. No order was sent." };
  }
  if (!(input.remainingTrialInr > 0)) {
    return { error: "Configured loss budget is exhausted. No order was sent." };
  }
  const lossCapInr = Math.min(tradeCapInr, input.remainingTrialInr);
  if (!(input.availableInr > 0)) return { error: "Available INR balance is zero." };
  if (!(input.entryUsd > 0) || !(input.contractValue > 0)) {
    return { error: "Missing price or contract value." };
  }
  if (!(input.stopUsd > input.entryUsd)) return { error: "Stop must be above the short entry." };
  const rates = feeAndFundingUsable(input.feeRate, input.fundingRate);
  if (!rates.ok) return { error: rates.reason };
  const leverage = Math.max(1, Math.floor(input.leverage));
  const feeRate = input.feeRate;
  const fundingPaid = input.fundingRate;
  const burden = 1 + (feeRate * 2 + fundingPaid) * leverage;
  const marginInr = marginBudget(input.availableInr, marginFraction) / burden;
  const notionalInr = marginInr * leverage;
  const inrPerContract = input.entryUsd * input.contractValue * inrPerUsd;
  const priceRiskPer = input.contractValue * (input.stopUsd - input.entryUsd) * inrPerUsd;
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
    return { error: "Configured isolated margin cannot fund the minimum order without exceeding the cap." };
  }
  const qty = Math.min(marginQty, lossQty);
  const filledNotional = qty * inrPerContract;
  const filledMargin = filledNotional / leverage;
  if (filledMargin > input.availableInr * marginFraction + 1e-6) {
    return { error: "Sized margin exceeds the configured fraction of available INR." };
  }
  const feesInr = feeRate * filledNotional * 2;
  const fundingInr = fundingPaid * filledNotional;
  const priceRiskInr = qty * priceRiskPer;
  const plannedLossInr = priceRiskInr + feesInr + fundingInr;
  if (!(plannedLossInr <= lossCapInr + 1e-6)) {
    return { error: "Planned loss exceeds the INR cap. No order was sent." };
  }
  const reserveInr = input.availableInr - filledMargin - feesInr - fundingInr;
  if (reserveInr < input.availableInr * reserveFraction) {
    return { error: "Trade would leave less than the configured available reserve." };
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
 * Open loss is signed_size * contract_value * (mark - entry) * the configured INR per USD.
 * Fees and funding are not inside that formula. They are ledger rows, and the sizer reserves them.
 * Wallet balance is not added on top. If the balance movement does not match
 * the full ledger sum, within 0.01 INR, the guard is unavailable. That is how
 * a marked-to-market balance, or a missing row, fails closed instead of
 * double-counting.
 *
 * The loss cap is the tighter of the configured daily loss and the configured
 * drawdown amount. Neither number is filled in by this module.
 * A stop can gap, a close can be rejected, and an unreadable book sends no
 * close. The configured cap is not a maximum loss.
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

function configuredLossLimit(dailyLossInr: number | null, drawdownLossInr: number | null): number | null {
  if (dailyLossInr == null || !Number.isFinite(dailyLossInr) || !(dailyLossInr > 0)) return null;
  if (drawdownLossInr == null || !Number.isFinite(drawdownLossInr) || !(drawdownLossInr > 0)) return null;
  return Math.min(dailyLossInr, drawdownLossInr);
}

export function measureDailyLoss(input: {
  armedAvailableInr: number;
  armedTotalInr: number | null;
  currentTotalInr: number | null;
  /** Current open-position mark PnL in INR. Null means it cannot be measured. 0 is flat. */
  openPnlInr: number | null;
  ledger: LedgerTotals | { complete: false; reason: string };
  dailyLossInr: number | null;
  drawdownLossInr: number | null;
}): DailyLoss {
  const limitInr = configuredLossLimit(input.dailyLossInr, input.drawdownLossInr);
  if (limitInr == null) {
    return {
      measured: false,
      guard: "unavailable",
      reason: `Configured daily loss and drawdown limits are required. ${LOSS_GUARD_UNAVAILABLE}`,
    };
  }
  if (!(input.armedAvailableInr > 0)) {
    return {
      measured: false,
      guard: "unavailable",
      reason: `Armed available INR is missing. ${LOSS_GUARD_UNAVAILABLE}`,
    };
  }
  const openKnown = input.openPnlInr != null && Number.isFinite(input.openPnlInr);
  const openLossInr = openKnown ? Math.max(0, -(input.openPnlInr as number)) : null;
  const markBreach = openLossInr != null && openLossInr >= limitInr - 1e-9;
  const markHit = (): DailyLoss => ({
    measured: true,
    breached: true,
    lossInr: openLossInr as number,
    limitInr,
    source: "open-mark",
    guard: "active",
  });
  if (!input.ledger.complete) {
    if (markBreach && openLossInr != null) return markHit();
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
    if (markBreach && openLossInr != null) return markHit();
    return {
      measured: false,
      guard: "unavailable",
      reason: `Wallet total INR was not captured at arm time or now. Position pnl fields are not used. ${LOSS_GUARD_UNAVAILABLE}`,
    };
  }
  const explained = input.currentTotalInr - input.armedTotalInr;
  if (Math.abs(explained - input.ledger.signedSumInr) > WALLET_LEDGER_TOLERANCE_INR) {
    if (markBreach && openLossInr != null) return markHit();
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
    breached: lossInr >= limitInr - 1e-9,
    lossInr,
    limitInr,
    source: "trading-ledger-plus-mark",
    guard: "active",
  };
}

/** USD-quote vanilla PnL converted at the configured INR rate. Null when any required input is missing. */
export function vanillaOpenPnlInr(input: {
  size: number;
  contractValue: number | null;
  entryUsd: number | null;
  markUsd: number | null;
  inrPerUsd: number | null;
}): number | null {
  if (!Number.isFinite(input.size) || input.size === 0) return 0;
  if (input.inrPerUsd == null || !Number.isFinite(input.inrPerUsd) || !(input.inrPerUsd > 0)) return null;
  if (input.contractValue == null || !(input.contractValue > 0)) return null;
  if (input.entryUsd == null || !(input.entryUsd > 0)) return null;
  if (input.markUsd == null || !(input.markUsd > 0)) return null;
  return input.size * input.contractValue * (input.markUsd - input.entryUsd) * input.inrPerUsd;
}

