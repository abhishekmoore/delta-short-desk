import { LIVE_RISK_CEILINGS, type LiveRiskPolicy, type SizingLimits } from "./risk-policy.ts";

/**
 * Test-only policy builder. Both numbers are required.
 * This is not read by the worker and it is not an operating default.
 */
export function testingRiskPolicy(dailyLossInr: number, inrPerUsd: number): LiveRiskPolicy {
  return {
    dailyLossInr,
    perTradeRiskFrac: LIVE_RISK_CEILINGS.perTradeRiskFrac,
    maxDrawdownFrac: LIVE_RISK_CEILINGS.maxDrawdownFrac,
    marginFraction: LIVE_RISK_CEILINGS.marginFraction,
    reserveFraction: LIVE_RISK_CEILINGS.reserveFractionMin,
    maxLivePositions: LIVE_RISK_CEILINGS.maxLivePositions,
    maxConsecutiveLosses: LIVE_RISK_CEILINGS.maxConsecutiveLosses,
    leverageCap: 2,
    outageLeverageCap: LIVE_RISK_CEILINGS.outageLeverageCap,
    inrPerUsd,
    openMarkAlertFrac: LIVE_RISK_CEILINGS.openMarkAlertFrac,
  };
}

export function testingSizingLimits(inrPerUsd: number): SizingLimits {
  return {
    marginFraction: LIVE_RISK_CEILINGS.marginFraction,
    reserveFraction: LIVE_RISK_CEILINGS.reserveFractionMin,
    perTradeRiskFrac: LIVE_RISK_CEILINGS.perTradeRiskFrac,
    inrPerUsd,
  };
}
