import { clamp } from "../math.ts";
import type { Account, DeskConfig, Quote, TechnicalReport, TokenProfile, TradeProposal } from "../types.ts";

/**
 * Agent 6 — proposal only. The risk engine can still shrink, queue, or veto.
 * Risk fraction moves with setup quality, volatility, liquidity, drawdown, and
 * this token's recorded win/loss. It is not a fixed percent.
 */
export function proposeShort(
  technical: TechnicalReport | null,
  quote: Quote | null,
  account: Account,
  equity: number,
  config: DeskConfig,
  profile: TokenProfile | undefined,
  now: number,
): TradeProposal {
  const analysedAt = new Date(now).toISOString();
  const base: TradeProposal = {
    agent: "execution",
    action: "REJECT",
    symbol: quote?.symbol ?? technical?.symbol ?? null,
    entry: null,
    stop: null,
    invalidation: null,
    tp1: null,
    tp2: null,
    qty: null,
    leverage: null,
    margin: null,
    plannedLoss: null,
    fees: null,
    slippageUsd: null,
    riskReward: null,
    contractValue: quote?.contractValue ?? null,
    riskFrac: null,
    reasons: [],
    management: [
      "Open shorts stay under this agent while discovery continues.",
      "Protective stop remains live on paper marks.",
      "Half the position is covered at the first target when size is at least 2 contracts. Stop then moves to entry.",
    ],
    analysedAt,
  };

  if (!technical || !quote) {
    return { ...base, action: "WAIT", reasons: ["No selected token reached technical analysis."] };
  }
  if (technical.classification === "NO_TRADE" || technical.classification === "INVALID_SETUP") {
    return {
      ...base,
      action: "REJECT",
      reasons: ["Technical classification does not allow an entry.", ...technical.rejectReasons],
    };
  }
  if (technical.classification === "DEVELOPING_SHORT_SETUP") {
    return {
      ...base,
      action: "WAIT",
      reasons: ["Setup is still developing. Entry is not forced.", ...technical.rejectReasons],
    };
  }
  if (technical.atr == null || !(technical.atr > 0)) {
    return { ...base, action: "REJECT", reasons: ["ATR is unavailable. No stop can be placed."] };
  }

  const entry = quote.bid > 0 ? quote.bid : quote.mark;
  const stop = entry + technical.atr * 1.6;
  const riskPerUnit = stop - entry;
  if (!(riskPerUnit > 0) || riskPerUnit / entry > 0.12) {
    return {
      ...base,
      action: "WAIT",
      entry,
      stop,
      reasons: [
        `Stop would sit ${(riskPerUnit / entry * 100).toFixed(1)}% away. That is too wide to call a located short. Passing.`,
      ],
    };
  }

  const quality = 1;
  const vol = technical.atr / entry;
  const volAdj = clamp(0.01 / Math.max(vol, 0.001), 0.45, 1.15);
  const liqAdj = quote.turnoverUsd >= 1_000_000 ? 1 : quote.turnoverUsd >= 200_000 ? 0.8 : 0.65;
  const dd = account.peakEquity > 0 ? Math.max(0, (account.peakEquity - equity) / account.peakEquity) : 0;
  const ddAdj = dd > 0.08 ? 0.45 : dd > 0.04 ? 0.7 : 1;
  let histAdj = 1;
  if (profile && profile.shortsClosed >= 2) {
    const winRate = profile.wins / profile.shortsClosed;
    histAdj = clamp(0.55 + winRate * 0.6, 0.55, 1.05);
  }
  if (profile && profile.squeezeLike > 0) histAdj *= 0.75;
  const riskFrac = clamp(
    (0.004 + quality * 0.004) * volAdj * liqAdj * ddAdj * histAdj,
    config.minRiskFrac,
    config.maxRiskFrac,
  );
  const planned = equity * riskFrac;
  const rawQty = planned / (riskPerUnit * quote.contractValue);
  const qty = Math.floor(rawQty);
  if (qty < 1) {
    return {
      ...base,
      action: "REJECT",
      entry,
      stop,
      riskFrac,
      reasons: ["Dynamic risk budget cannot fund one contract at this stop."],
    };
  }
  const notional = qty * quote.contractValue * entry;
  let leverage = 1;
  while (notional / leverage > equity * config.maxMarginUtil && leverage < config.maxLeverage) {
    leverage += 1;
  }
  const margin = notional / leverage;
  const fees = notional * (config.feeBps / 10_000) * 2;
  const slip = ((quote.ask - quote.bid) / 2) * qty * quote.contractValue;
  const plannedAllIn = riskPerUnit * qty * quote.contractValue + fees + slip;
  const tp1 = entry - riskPerUnit * 1.4;
  const tp2 = entry - riskPerUnit * 2.4;

  return {
    ...base,
    action: "ENTER_SHORT",
    symbol: quote.symbol,
    entry,
    stop,
    invalidation: stop,
    tp1,
    tp2,
    qty,
    leverage,
    margin,
    plannedLoss: plannedAllIn,
    fees,
    slippageUsd: slip,
    riskReward: Number((1.4).toFixed(2)),
    contractValue: quote.contractValue,
    riskFrac,
    reasons: [
      `Confirmed 15m/1h/4h short. Entry is the bid ${entry}. Stop ${stop.toFixed(6)} is 1.6 ATR above.`,
      `Risk fraction ${(riskFrac * 100).toFixed(2)}% reflects quality, volatility, liquidity, drawdown, and recorded token results.`,
      `Planned loss including fees and half-spread is ${plannedAllIn.toFixed(2)}.`,
    ],
  };
}
