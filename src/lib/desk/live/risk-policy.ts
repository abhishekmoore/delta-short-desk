/**
 * Live risk policy. There is no operating default.
 * A missing, blank, or non-numeric value is a refusal, not a permissive fallback.
 * A value past a hard ceiling is a refusal, not a silent clamp.
 * Configuring this policy does not enable live entries and does not place an order.
 * resolveConfig still forces liveTradingEnabled false.
 */

export const LIVE_RISK_KEYS = [
  "SHORTLINE_DAILY_LOSS_INR",
  "SHORTLINE_PER_TRADE_RISK_FRAC",
  "SHORTLINE_MAX_DRAWDOWN_FRAC",
  "SHORTLINE_MARGIN_FRACTION",
  "SHORTLINE_RESERVE_FRACTION",
  "SHORTLINE_MAX_LIVE_POSITIONS",
  "SHORTLINE_MAX_CONSECUTIVE_LOSSES",
  "SHORTLINE_LEVERAGE_CAP",
  "SHORTLINE_OUTAGE_LEVERAGE_CAP",
  "SHORTLINE_INR_PER_USD",
  "SHORTLINE_OPEN_MARK_ALERT_FRAC",
] as const;

/** Hard ceilings. These are not substituted when a key is missing. */
export const LIVE_RISK_CEILINGS = {
  leverageCap: 5,
  outageLeverageCap: 2,
  marginFraction: 0.05,
  perTradeRiskFrac: 0.012,
  reserveFractionMin: 0.2,
  maxLivePositions: 1,
  maxDrawdownFrac: 0.12,
  maxConsecutiveLosses: 3,
  openMarkAlertFrac: 0.03,
} as const;

export const HARD_OUTAGE_LEVERAGE_CEILING = LIVE_RISK_CEILINGS.outageLeverageCap;

export type LiveRiskPolicy = {
  dailyLossInr: number;
  perTradeRiskFrac: number;
  maxDrawdownFrac: number;
  marginFraction: number;
  reserveFraction: number;
  maxLivePositions: number;
  maxConsecutiveLosses: number;
  leverageCap: number;
  outageLeverageCap: number;
  inrPerUsd: number;
  openMarkAlertFrac: number;
};

export type RiskPolicyResult = { ok: true; policy: LiveRiskPolicy } | { ok: false; reasons: string[] };

export type SizingLimits = {
  marginFraction: number;
  reserveFraction: number;
  perTradeRiskFrac: number;
  inrPerUsd: number;
};

function raw(env: Record<string, string | undefined>, key: string): string {
  const value = env[key];
  return typeof value === "string" ? value.trim() : "";
}

function positive(env: Record<string, string | undefined>, key: string, reasons: string[]): number | null {
  const text = raw(env, key);
  if (!text) {
    reasons.push(`${key} is missing. No default was applied.`);
    return null;
  }
  const value = Number(text);
  if (!Number.isFinite(value) || !(value > 0)) {
    reasons.push(`${key} must be a finite number above zero. No default was applied.`);
    return null;
  }
  return value;
}

function integerIn(value: number | null, key: string, max: number, reasons: string[]): number | null {
  if (value == null) return null;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    reasons.push(`${key} must be an integer from 1 to ${max}. A higher value was refused.`);
    return null;
  }
  return value;
}

/**
 * Read the live risk policy from the environment.
 * Empty input is incomplete. Nothing in this function inserts a loss cap.
 */
export function readRiskPolicy(env: Record<string, string | undefined>): RiskPolicyResult {
  const reasons: string[] = [];
  const dailyLossInr = positive(env, "SHORTLINE_DAILY_LOSS_INR", reasons);
  const perTradeRiskFrac = positive(env, "SHORTLINE_PER_TRADE_RISK_FRAC", reasons);
  const maxDrawdownFrac = positive(env, "SHORTLINE_MAX_DRAWDOWN_FRAC", reasons);
  const marginFraction = positive(env, "SHORTLINE_MARGIN_FRACTION", reasons);
  const reserveFraction = positive(env, "SHORTLINE_RESERVE_FRACTION", reasons);
  const maxLivePositions = integerIn(positive(env, "SHORTLINE_MAX_LIVE_POSITIONS", reasons), "SHORTLINE_MAX_LIVE_POSITIONS", LIVE_RISK_CEILINGS.maxLivePositions, reasons);
  const maxConsecutiveLosses = integerIn(
    positive(env, "SHORTLINE_MAX_CONSECUTIVE_LOSSES", reasons),
    "SHORTLINE_MAX_CONSECUTIVE_LOSSES",
    LIVE_RISK_CEILINGS.maxConsecutiveLosses,
    reasons,
  );
  const leverageCap = integerIn(positive(env, "SHORTLINE_LEVERAGE_CAP", reasons), "SHORTLINE_LEVERAGE_CAP", LIVE_RISK_CEILINGS.leverageCap, reasons);
  const outageLeverageCap = integerIn(
    positive(env, "SHORTLINE_OUTAGE_LEVERAGE_CAP", reasons),
    "SHORTLINE_OUTAGE_LEVERAGE_CAP",
    LIVE_RISK_CEILINGS.outageLeverageCap,
    reasons,
  );
  const inrPerUsd = positive(env, "SHORTLINE_INR_PER_USD", reasons);
  const openMarkAlertFrac = positive(env, "SHORTLINE_OPEN_MARK_ALERT_FRAC", reasons);

  if (perTradeRiskFrac != null && perTradeRiskFrac > LIVE_RISK_CEILINGS.perTradeRiskFrac) {
    reasons.push("SHORTLINE_PER_TRADE_RISK_FRAC is above the hard ceiling. It was not clamped.");
  }
  if (maxDrawdownFrac != null && maxDrawdownFrac > LIVE_RISK_CEILINGS.maxDrawdownFrac) {
    reasons.push("SHORTLINE_MAX_DRAWDOWN_FRAC is above the hard ceiling. It was not clamped.");
  }
  if (marginFraction != null && marginFraction > LIVE_RISK_CEILINGS.marginFraction) {
    reasons.push("SHORTLINE_MARGIN_FRACTION is above the hard ceiling. It was not clamped.");
  }
  if (reserveFraction != null && reserveFraction < LIVE_RISK_CEILINGS.reserveFractionMin) {
    reasons.push("SHORTLINE_RESERVE_FRACTION is below the hard floor. A smaller reserve was refused.");
  }
  if (reserveFraction != null && reserveFraction >= 1) {
    reasons.push("SHORTLINE_RESERVE_FRACTION must be below 1.");
  }
  if (openMarkAlertFrac != null && openMarkAlertFrac > LIVE_RISK_CEILINGS.openMarkAlertFrac) {
    reasons.push("SHORTLINE_OPEN_MARK_ALERT_FRAC is above the hard ceiling. It was not clamped.");
  }
  if (inrPerUsd != null && inrPerUsd > 1_000) {
    reasons.push("SHORTLINE_INR_PER_USD is not a plausible conversion. No order was sized from it.");
  }
  if (leverageCap != null && outageLeverageCap != null && outageLeverageCap > leverageCap) {
    reasons.push("SHORTLINE_OUTAGE_LEVERAGE_CAP is above SHORTLINE_LEVERAGE_CAP.");
  }

  if (
    reasons.length > 0 ||
    dailyLossInr == null ||
    perTradeRiskFrac == null ||
    maxDrawdownFrac == null ||
    marginFraction == null ||
    reserveFraction == null ||
    maxLivePositions == null ||
    maxConsecutiveLosses == null ||
    leverageCap == null ||
    outageLeverageCap == null ||
    inrPerUsd == null ||
    openMarkAlertFrac == null
  ) {
    return { ok: false, reasons: reasons.length > 0 ? reasons : ["Risk policy is incomplete. No default was applied."] };
  }
  if (
    perTradeRiskFrac > LIVE_RISK_CEILINGS.perTradeRiskFrac ||
    maxDrawdownFrac > LIVE_RISK_CEILINGS.maxDrawdownFrac ||
    marginFraction > LIVE_RISK_CEILINGS.marginFraction ||
    reserveFraction < LIVE_RISK_CEILINGS.reserveFractionMin ||
    reserveFraction >= 1 ||
    openMarkAlertFrac > LIVE_RISK_CEILINGS.openMarkAlertFrac ||
    inrPerUsd > 1_000 ||
    outageLeverageCap > leverageCap
  ) {
    return { ok: false, reasons };
  }
  return {
    ok: true,
    policy: {
      dailyLossInr,
      perTradeRiskFrac,
      maxDrawdownFrac,
      marginFraction,
      reserveFraction,
      maxLivePositions,
      maxConsecutiveLosses,
      leverageCap,
      outageLeverageCap,
      inrPerUsd,
      openMarkAlertFrac,
    },
  };
}

export function sizingLimits(policy: LiveRiskPolicy): SizingLimits {
  return {
    marginFraction: policy.marginFraction,
    reserveFraction: policy.reserveFraction,
    perTradeRiskFrac: policy.perTradeRiskFrac,
    inrPerUsd: policy.inrPerUsd,
  };
}

/**
 * Position realized_pnl and unrealized_pnl do not name a currency in the India swagger.
 * The public product object and the docs product table disagree on USD versus INR.
 * These fields are never added, and they are not treated as zero.
 */
export function positionPnlUsable(): { usable: false; reason: string } {
  return {
    usable: false,
    reason: "Position realized_pnl and unrealized_pnl have no currency. They were not added to the loss.",
  };
}

export function feeAndFundingUsable(feeRate: number, fundingRate: number): { ok: true } | { ok: false; reason: string } {
  if (!Number.isFinite(feeRate) || feeRate < 0 || feeRate > 0.05) {
    return { ok: false, reason: "Fee rate is missing or not a usable fraction. No order was sent." };
  }
  if (!Number.isFinite(fundingRate) || fundingRate < 0 || fundingRate > 0.05) {
    return { ok: false, reason: "Funding rate is missing or not a usable fraction. No order was sent." };
  }
  return { ok: true };
}

export type CloseLoss = { walletLossInr: number | null };

/**
 * Consecutive losses from newest close to oldest.
 * walletLossInr is the cumulative measured loss at that close.
 * A null amount makes the streak unavailable. An empty history is a known streak of zero.
 * The delta versus the next older close is the loss of that close. A non-positive delta resets the streak.
 */
export function countConsecutiveLosingCloses(closesNewestFirst: readonly CloseLoss[]): { known: true; streak: number } | { known: false; reason: string } {
  let streak = 0;
  for (let index = 0; index < closesNewestFirst.length; index += 1) {
    const loss = closesNewestFirst[index]?.walletLossInr;
    if (loss == null || !Number.isFinite(loss)) {
      return { known: false, reason: "A closed position has no measured INR loss. Consecutive losses are unavailable. No new entry." };
    }
    const older = index + 1 < closesNewestFirst.length ? closesNewestFirst[index + 1]?.walletLossInr : 0;
    if (older == null || !Number.isFinite(older)) {
      return { known: false, reason: "A closed position has no measured INR loss. Consecutive losses are unavailable. No new entry." };
    }
    if (loss - older > 0.01) streak += 1;
    else break;
  }
  return { known: true, streak };
}
