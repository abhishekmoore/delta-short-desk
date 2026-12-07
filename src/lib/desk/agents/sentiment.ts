import { clamp, median, stdev } from "../math.ts";
import type { Quote, SentimentReport } from "../types.ts";

/**
 * Agent 1 — cross-sectional sentiment of the eligible Delta universe.
 * BTC and ETH are ordinary contracts if they happen to be eligible. They are
 * not benchmarks and the report is valid when neither symbol is present.
 */
export function analyseSentiment(quotes: Quote[], now: number): SentimentReport {
  const changes = quotes.map((q) => q.change24h);
  const sample = changes.length;
  const med = median(changes);
  const dispersion = stdev(changes);
  const up = changes.filter((c) => c > 0.15).length / Math.max(sample, 1);
  const down = changes.filter((c) => c < -0.15).length / Math.max(sample, 1);
  const warnings: string[] = [];
  const conditions: string[] = [];

  let sentiment: SentimentReport["sentiment"] = "NEUTRAL";
  if (sample < 12) {
    sentiment = "UNCERTAIN";
    warnings.push("Fewer than 12 eligible perpetuals. Sentiment is not actionable.");
  } else if (dispersion >= 10 && Math.abs(med) < 1.5 && up < 0.62 && down < 0.62) {
    sentiment = "HIGH_VOLATILITY";
    conditions.push("Cross-sectional dispersion is wide without a directional majority.");
  } else if (med <= -0.6 && down >= 0.58) {
    sentiment = "BEARISH";
    conditions.push("Median contract is down and most of the universe is offered.");
  } else if (med >= 0.6 && up >= 0.58) {
    sentiment = "BULLISH";
    conditions.push("Median contract is up and most of the universe is bid.");
  } else {
    sentiment = "NEUTRAL";
    conditions.push("No broad directional majority inside the Delta perpetual universe.");
  }

  if (dispersion >= 8 && sentiment !== "HIGH_VOLATILITY" && sentiment !== "UNCERTAIN") {
    warnings.push("Dispersion is elevated. Individual tokens can diverge from the median.");
  }
  conditions.push(
    `${sample} eligible perpetuals. Median 24h change ${med.toFixed(2)}%. Up breadth ${(up * 100).toFixed(0)}%, down breadth ${(down * 100).toFixed(0)}%.`,
  );
  conditions.push("Sentiment is the universe median. No BTC or ETH benchmark is required.");

  const separation =
    sentiment === "BULLISH" || sentiment === "BEARISH"
      ? Math.abs(med) + Math.abs(up - down) * 4
      : sentiment === "HIGH_VOLATILITY"
        ? dispersion / 12
        : sentiment === "UNCERTAIN"
          ? 0.2
          : 0.45;
  const confidence = clamp(0.35 + separation / 8 + Math.min(sample, 80) / 400, 0.15, 0.92);

  return {
    agent: "sentiment",
    sentiment,
    confidence: Number(confidence.toFixed(2)),
    conditions,
    warnings,
    evidence: {
      sample,
      medianChange: Number(med.toFixed(4)),
      upBreadth: Number(up.toFixed(4)),
      downBreadth: Number(down.toFixed(4)),
      dispersion: Number(dispersion.toFixed(4)),
      btcUsedAsBenchmark: false,
      ethUsedAsBenchmark: false,
    },
    analysedAt: new Date(now).toISOString(),
  };
}
