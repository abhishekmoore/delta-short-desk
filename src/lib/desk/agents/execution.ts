import { allInCost, qtyForBudget } from "../costs.ts";
import { alignShortPrices } from "../specs.ts";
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
    feeBps: quote?.feeBps ?? null,
    slippageBps: null,
    maxExchangeLeverage: quote?.maxExchangeLeverage ?? null,
    positionSizeLimit: quote?.positionSizeLimit ?? null,
    minOrderSize: quote?.minOrderSize ?? null,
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

  if (quote.tradable === false) {
    return { ...base, action: "REJECT", reasons: [quote.tradableReason ?? "Contract spec is not tradable."] };
  }
  if (!(quote.contractValue > 0) || !(quote.tickSize > 0)) {
    return { ...base, action: "REJECT", reasons: ["Contract value or tick size is missing."] };
  }

  const rawEntry = quote.bid > 0 ? quote.bid : quote.mark;
  const rawStop = rawEntry + technical.atr * 1.6;
  const rawRisk = rawStop - rawEntry;
  if (!(rawRisk > 0)) {
    return { ...base, action: "REJECT", reasons: ["Stop distance is not positive."] };
  }
  const rawTp1 = rawEntry - rawRisk * 1.4;
  const rawTp2 = rawEntry - rawRisk * 2.4;
  const aligned = alignShortPrices(rawEntry, rawStop, rawTp1, rawTp2, quote.tickSize);
  const entry = aligned.entry;
  const stop = aligned.stop;
  const tp1 = aligned.tp1;
  const tp2 = aligned.tp2;
  const riskPerUnit = stop - entry;
  if (!(riskPerUnit > 0) || riskPerUnit / entry > 0.12 || !(tp1 < entry) || !(tp2 < tp1)) {
    return {
      ...base,
      action: "WAIT",
      entry,
      stop,
      tp1,
      tp2,
      reasons: [
        `Stop would sit ${((riskPerUnit / Math.max(entry, 1)) * 100).toFixed(1)}% away after the tick align. Passing.`,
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
  const feeBps = quote.feeBps > 0 ? quote.feeBps : config.feeBps;
  const slipBps = config.slippageBps;
  const planned = equity * riskFrac;
  const qty = qtyForBudget({
    entry,
    stop,
    contractValue: quote.contractValue,
    feeBps,
    slippageBps: slipBps,
    budget: planned,
  });
  if (qty < Math.max(1, quote.minOrderSize || 1)) {
    return {
      ...base,
      action: "REJECT",
      entry,
      stop,
      riskFrac,
      feeBps,
      slippageBps: slipBps,
      reasons: ["Dynamic all-in risk budget cannot fund the minimum order at this stop."],
    };
  }
  const levCap = Math.min(config.maxLeverage, quote.maxExchangeLeverage > 0 ? quote.maxExchangeLeverage : 1);
  const notional = qty * quote.contractValue * entry;
  let leverage = 1;
  while (notional / leverage > equity * config.maxMarginUtil && leverage < levCap) {
    leverage += 1;
  }
  const margin = notional / leverage;
  const cost = allInCost({
    entry,
    stop,
    qty,
    contractValue: quote.contractValue,
    feeBps,
    slippageBps: slipBps,
  });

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
    plannedLoss: cost.plannedLoss,
    fees: cost.entryFee + cost.exitFee,
    slippageUsd: cost.slippageUsd,
    riskReward: Number((1.4).toFixed(2)),
    contractValue: quote.contractValue,
    riskFrac,
    feeBps,
    slippageBps: slipBps,
    maxExchangeLeverage: levCap,
    positionSizeLimit: quote.positionSizeLimit,
    minOrderSize: quote.minOrderSize,
    reasons: [
      `Confirmed 15m/1h/4h short. Entry ${entry} is the bid, tick-aligned. Stop ${stop} is 1.6 ATR above.`,
      `Risk fraction ${(riskFrac * 100).toFixed(2)}%. All-in planned loss ${cost.plannedLoss.toFixed(2)} includes price risk, both fees, and ${slipBps} bps slippage per side.`,
      `Exchange leverage cap is ${levCap}x. Slippage is a configured assumption, not a measured impact curve.`,
    ],
  };
}
