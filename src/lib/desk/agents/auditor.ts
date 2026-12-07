import type {
  Quote,
  RotationReport,
  ScannerCandidate,
  ScannerReport,
  SelectionReport,
  SentimentReport,
  TokenProfile,
} from "../types.ts";

export function memoryPenalty(profile: TokenProfile | undefined): { penalty: number; warnings: string[] } {
  if (!profile) return { penalty: 0, warnings: [] };
  const warnings: string[] = [];
  let penalty = 0;
  if (profile.squeezeLike > 0) {
    penalty += profile.squeezeLike * 1.4;
    warnings.push(
      `${profile.squeezeLike} recorded short(s) were stopped without ever trading in favour. Treat a similar setup as squeeze-prone.`,
    );
  }
  if (profile.failedFollowthroughs > 0) {
    penalty += Math.max(0, profile.failedFollowthroughs - profile.squeezeLike) * 1.1;
    warnings.push(`${profile.failedFollowthroughs} recorded setup(s) failed to follow through.`);
  }
  if (profile.shortsClosed >= 2 && profile.losses > profile.wins) {
    penalty += 0.8;
    warnings.push(
      `Closed shorts are ${profile.losses} losses to ${profile.wins} wins. Realised ${profile.realizedPnl.toFixed(2)}.`,
    );
  }
  return { penalty: Math.min(4, penalty), warnings };
}

/**
 * Agent 4 — pick one candidate, reject all, or wait.
 * Historical notes change the ranking. They are not a guarantee against stops.
 */
export function auditCandidates(
  scanner: ScannerReport,
  sentiment: SentimentReport,
  rotation: RotationReport,
  profiles: Map<string, TokenProfile>,
  quotes: Map<string, Quote>,
  minScore: number,
  now: number,
): SelectionReport {
  const strength = new Set(rotation.relativeStrength.map((r) => r.symbol));
  const cards = scanner.candidates.map((c) => {
    const mem = memoryPenalty(profiles.get(c.symbol));
    const quote = quotes.get(c.symbol);
    const warnings = [...mem.warnings];
    let penalty = mem.penalty;
    if (strength.has(c.symbol)) {
      penalty += 2;
      warnings.push("Rotation agent flags relative strength. Do not short strength just because the index is heavy.");
    }
    if (quote && quote.funding < -0.02) {
      penalty += 0.6;
      warnings.push("Negative funding: existing shorts are paying. That is a squeeze warning, not proof of one.");
    }
    if (sentiment.sentiment === "BULLISH" && c.change24h > sentiment.evidence.medianChange) {
      penalty += 1;
      warnings.push("Token is not actually weaker than a bullish tape.");
    }
    const adjusted = c.score - penalty;
    const passed = adjusted >= minScore && !strength.has(c.symbol);
    return {
      symbol: c.symbol,
      adjustedScore: Number(adjusted.toFixed(3)),
      rawScore: c.score,
      memoryPenalty: Number(penalty.toFixed(3)),
      warnings,
      passed,
    };
  });

  const analysedAt = new Date(now).toISOString();
  if (sentiment.sentiment === "UNCERTAIN") {
    return {
      agent: "auditor",
      decision: "WAIT",
      symbol: null,
      why: "Agent 1 sentiment is UNCERTAIN. No token is promoted.",
      comparedWith: "No comparison. The tape itself is not reliable enough.",
      cards,
      analysedAt,
    };
  }
  if (scanner.candidates.length === 0) {
    return {
      agent: "auditor",
      decision: "REJECT_ALL",
      symbol: null,
      why: "Agent 3 returned no candidate above the investigation threshold.",
      comparedWith: "Nothing to compare.",
      cards,
      analysedAt,
    };
  }

  const viable = cards.filter((c) => c.passed).sort((a, b) => b.adjustedScore - a.adjustedScore);
  if (viable.length === 0) {
    const best = [...cards].sort((a, b) => b.adjustedScore - a.adjustedScore)[0];
    return {
      agent: "auditor",
      decision: best && best.adjustedScore > 1 ? "WAIT" : "REJECT_ALL",
      symbol: null,
      why: best
        ? `No candidate cleared the trap audit. Best adjusted score is ${best.symbol} at ${best.adjustedScore}.`
        : "No candidate cleared the trap audit.",
      comparedWith: cards.map((c) => `${c.symbol} adjusted ${c.adjustedScore} (penalty ${c.memoryPenalty})`).join("; "),
      cards,
      analysedAt,
    };
  }

  const pick = viable[0];
  const others = cards.filter((c) => c.symbol !== pick.symbol);
  const candidate = scanner.candidates.find((c) => c.symbol === pick.symbol) as ScannerCandidate;
  return {
    agent: "auditor",
    decision: "SELECT",
    symbol: pick.symbol,
    why: `${pick.symbol} has the best adjusted score (${pick.adjustedScore}) after memory and trap penalties. ${candidate.why}`,
    comparedWith:
      others.length === 0
        ? "No other candidate was returned."
        : others
            .map((c) => `${c.symbol} adjusted ${c.adjustedScore} versus ${pick.adjustedScore}`)
            .join("; "),
    cards,
    analysedAt,
  };
}
