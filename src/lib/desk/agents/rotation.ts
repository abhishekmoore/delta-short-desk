import type { Quote, RotationReport, SentimentReport, ShiftRow } from "../types.ts";

/**
 * Agent 2 — tokens moving independently of the Agent 1 median.
 * Weakness is residual versus the Delta universe, not versus BTC or ETH.
 */
export function analyseRotation(
  quotes: Quote[],
  sentiment: SentimentReport,
  now: number,
): RotationReport {
  const med = sentiment.evidence.medianChange;
  const rows: ShiftRow[] = quotes.map((q) => {
    const residual = q.change24h - med;
    const weak = residual <= -1.25;
    const strong = residual >= 1.5;
    const reason = weak
      ? `${q.symbol} is ${Math.abs(residual).toFixed(2)} pts weaker than the Delta median (${med.toFixed(2)}%).`
      : `${q.symbol} is ${residual.toFixed(2)} pts stronger than the Delta median. Not a short candidate on relative strength.`;
    return {
      symbol: q.symbol,
      change24h: q.change24h,
      residual: Number(residual.toFixed(4)),
      turnoverUsd: q.turnoverUsd,
      oiChange6hUsd: q.oiChange6hUsd,
      spreadBps: q.spreadBps,
      mark: q.mark,
      flag: weak ? "INDEPENDENT_WEAKNESS" : "RELATIVE_STRENGTH",
      reason: weak || strong ? reason : `${q.symbol} is tracking the median.`,
    };
  });

  const weakening = rows
    .filter((r) => r.residual <= -1.25)
    .sort((a, b) => a.residual - b.residual)
    .slice(0, 8)
    .map((r) => ({
      ...r,
      flag: "INDEPENDENT_WEAKNESS" as const,
      reason:
        sentiment.sentiment === "BULLISH"
          ? `${r.reason} The broader tape is bid, so this weakness is independent.`
          : r.reason,
    }));

  const relativeStrength = rows
    .filter((r) => r.residual >= 1.5)
    .sort((a, b) => b.residual - a.residual)
    .slice(0, 6);

  return {
    agent: "rotation",
    weakening,
    relativeStrength,
    analysedAt: new Date(now).toISOString(),
  };
}
