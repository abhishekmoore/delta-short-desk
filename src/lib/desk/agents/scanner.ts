import { clamp, percentileRank } from "../math.ts";
import type { Quote, RotationReport, ScannerCandidate, ScannerReport, SentimentReport } from "../types.ts";

function ordinal(n: number): string {
  const v = Math.abs(Math.round(n));
  const mod100 = v % 100;
  const mod10 = v % 10;
  const suffix = mod100 >= 11 && mod100 <= 13 ? "th" : mod10 === 1 ? "st" : mod10 === 2 ? "nd" : mod10 === 3 ? "rd" : "th";
  return `${v}${suffix}`;
}

function rangeLocation(q: Quote): number {
  const span = q.high24 - q.low24;
  if (!(span > 0)) return 0.5;
  return clamp((q.mark - q.low24) / span, 0, 1);
}

/**
 * Agent 3 — top three names that deserve a short investigation.
 * The biggest loser is penalised once the move looks exhausted.
 */
export function scoreCandidate(
  q: Quote,
  medianChange: number,
  turnoverSample: number[],
  rotationSymbols: Set<string>,
): { score: number; why: string; risks: string[]; liquidityNote: string } {
  const residual = medianChange - q.change24h;
  const weakness = clamp(residual, -2, 8);
  const exhaustion = q.change24h < -12 ? (q.change24h + 12) * 0.85 : 0;
  const loc = rangeLocation(q);
  const location = loc < 0.12 ? -2.4 : loc < 0.45 ? 1.6 : loc > 0.82 ? -1.1 : 0.35;
  const turnP = percentileRank(q.turnoverUsd, turnoverSample);
  const liq = turnP * 2.2;
  const oi = q.oiUsd >= 100_000 ? 0.7 : q.oiUsd >= 25_000 ? 0.1 : -1.3;
  const spread = q.spreadBps > 25 ? -1.6 : q.spreadBps > 12 ? -0.45 : 0.35;
  const dead = Math.abs(q.change24h) < 0.35 ? -1.6 : 0;
  const chaotic = Math.abs(q.change24h) > 25 ? -1.5 : 0;
  const rotationBoost = rotationSymbols.has(q.symbol) ? 0.55 : 0;
  const oiRiseIntoWeakness = q.change24h < -1 && q.oiChange6hUsd > 0 ? 0.35 : 0;
  const score =
    weakness + exhaustion + location + liq + oi + spread + dead + chaotic + rotationBoost + oiRiseIntoWeakness;

  const risks: string[] = [];
  if (q.change24h < -12) risks.push("Already extended lower. A short here may be late.");
  if (loc < 0.12) risks.push("Price is pinned near the 24h low.");
  if (q.oiUsd < 25_000) risks.push("Open interest is thin. Squeeze risk is higher.");
  if (q.spreadBps > 12) risks.push(`Spread is ${q.spreadBps.toFixed(1)} bps.`);
  if (q.funding < -0.02) risks.push("Funding is negative enough that shorts are paying.");
  if (risks.length === 0) risks.push("No single extreme risk flag. Liquidity and structure still need the auditor.");

  const liquidityNote = `Turnover rank ${ordinal(Math.round(turnP * 100))} percentile. Spread ${q.spreadBps.toFixed(1)} bps. OI $${Math.round(q.oiUsd).toLocaleString("en-US")}.`;
  const why = rotationSymbols.has(q.symbol)
    ? `Weaker than the Delta median by ${residual.toFixed(2)} pts and already flagged by the rotation agent. Score ${score.toFixed(2)}.`
    : `Weaker than the Delta median by ${residual.toFixed(2)} pts with usable turnover. Score ${score.toFixed(2)}. Not selected for being the largest loser.`;

  return { score, why, risks, liquidityNote };
}

export function scanTopThree(
  quotes: Quote[],
  sentiment: SentimentReport,
  rotation: RotationReport,
  minScore: number,
  now: number,
): ScannerReport {
  const turnoverSample = quotes.map((q) => q.turnoverUsd);
  const rotationSymbols = new Set(rotation.weakening.map((w) => w.symbol));
  const ranked = quotes
    .map((q) => {
      const scored = scoreCandidate(q, sentiment.evidence.medianChange, turnoverSample, rotationSymbols);
      const candidate: ScannerCandidate = {
        symbol: q.symbol,
        mark: q.mark,
        change24h: q.change24h,
        turnoverUsd: q.turnoverUsd,
        oiUsd: q.oiUsd,
        spreadBps: q.spreadBps,
        score: Number(scored.score.toFixed(3)),
        liquidityNote: scored.liquidityNote,
        why: scored.why,
        risks: scored.risks,
        quoteTimestamp: new Date(q.timestampMs).toISOString(),
        dataAgeMs: Math.max(0, now - q.timestampMs),
      };
      return candidate;
    })
    .filter((c) => c.score >= minScore)
    .sort((a, b) => b.score - a.score);

  return {
    agent: "scanner",
    candidates: ranked.slice(0, 3),
    scanned: quotes.length,
    analysedAt: new Date(now).toISOString(),
  };
}
