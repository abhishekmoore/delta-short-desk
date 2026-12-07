import { atr, lastEma, macd, rsi, swingHigh, swingLow } from "../indicators.ts";
import type { Candle, Quote, SetupClass, TechnicalReport } from "../types.ts";

export type CandleSet = { m15: Candle[]; h1: Candle[]; h4: Candle[] };

function lowerStructure(candles: Candle[]): { lowerHigh: boolean; lowerLow: boolean } {
  if (candles.length < 16) return { lowerHigh: false, lowerLow: false };
  const mid = candles.length - 8;
  const recentHigh = swingHigh(candles, mid, candles.length);
  const priorHigh = swingHigh(candles, mid - 8, mid);
  const recentLow = swingLow(candles, mid, candles.length);
  const priorLow = swingLow(candles, mid - 8, mid);
  return {
    lowerHigh: recentHigh != null && priorHigh != null && recentHigh < priorHigh,
    lowerLow: recentLow != null && priorLow != null && recentLow < priorLow,
  };
}

/**
 * Agent 5 — 15m entry, 1h direction, 4h context.
 * Does not chase a move that has already run more than ~2 ATR.
 */
export function analyseTechnical(quote: Quote, candles: CandleSet, now: number): TechnicalReport {
  const c15 = candles.m15;
  const c1 = candles.h1;
  const c4 = candles.h4;
  const closes15 = c15.map((c) => c.close);
  const closes1 = c1.map((c) => c.close);
  const closes4 = c4.map((c) => c.close);
  const atr15 = atr(c15, 14);
  const rsi15 = rsi(closes15, 14);
  const macd15 = macd(closes15);
  const ema1 = lastEma(closes1, 20);
  const ema4 = lastEma(closes4, 20);
  const s1 = lowerStructure(c1);
  const s4 = lowerStructure(c4);
  const structure: string[] = [];
  const confirmation: string[] = [];
  const invalidation: string[] = [];
  const reject: string[] = [];
  const entry: string[] = [];

  if (c15.length < 20 || c1.length < 20 || c4.length < 20) {
    return {
      agent: "technical",
      symbol: quote.symbol,
      mark: quote.mark,
      classification: "NO_TRADE",
      structure: ["Candle history is too short on at least one timeframe."],
      entryConditions: [],
      confirmation: [],
      invalidation: [],
      rejectReasons: ["Refusing to invent structure from missing candles."],
      atr: atr15,
      rsi15,
      analysedAt: new Date(now).toISOString(),
    };
  }

  const last = c15[c15.length - 1];
  const drop3 = c15[c15.length - 4].close - last.close;
  if (atr15 != null && drop3 > atr15 * 2.2) {
    reject.push(
      `Last three 15m closes fell ${drop3.toFixed(4)}, more than 2.2 ATR (${atr15.toFixed(4)}). That is a chase, not an entry.`,
    );
  }
  if (rsi15 != null && rsi15 < 30) {
    reject.push(`15m RSI is ${rsi15.toFixed(1)}. Momentum is already washed out.`);
  }
  if (rsi15 != null && rsi15 > 62) {
    reject.push(`15m RSI is ${rsi15.toFixed(1)}. There is no bearish momentum yet.`);
  }

  const below1 = ema1 != null && quote.mark < ema1;
  const below4 = ema4 != null && quote.mark < ema4;
  if (s1.lowerHigh) structure.push("1h printed a lower high versus the prior swing.");
  else structure.push("1h has not printed a lower high.");
  if (s1.lowerLow) structure.push("1h printed a lower low.");
  if (below1) structure.push(`Mark is below the 1h EMA20 (${ema1?.toFixed(6)}).`);
  else structure.push("Mark is not below the 1h EMA20.");
  if (s4.lowerHigh && below4) structure.push("4h context is still heavy: lower high and price under EMA20.");
  else if (!below4) structure.push("4h mark is still above EMA20. Broader trend is not confirmed bearish.");
  else structure.push("4h is mixed.");

  const priorHigh = swingHigh(c15, c15.length - 12, c15.length - 1);
  const rejected =
    priorHigh != null && last.high >= priorHigh * 0.998 && last.close < last.open && last.close < priorHigh;
  if (rejected) confirmation.push("15m rejected a recent high and closed back down.");
  if (macd15 && macd15.hist < 0) confirmation.push("15m MACD histogram is negative.");
  else confirmation.push("15m MACD histogram is not negative. Momentum confirmation is missing.");
  if (last.volume > 0) {
    const avgVol = c15.slice(-12, -1).reduce((a, c) => a + c.volume, 0) / 11;
    if (last.close < last.open && last.volume > avgVol) confirmation.push("Down close came with above-average 15m volume.");
  }

  const swing = swingHigh(c15, c15.length - 10, c15.length) ?? quote.high24;
  invalidation.push(`A 15m close above ${swing.toFixed(6)} breaks the short structure.`);
  if (ema1 != null) invalidation.push(`Reclaim of the 1h EMA20 (${ema1.toFixed(6)}) removes directional confirmation.`);
  entry.push("Prefer a 15m rejection or a failed retest under the 1h EMA, not a market chase.");
  entry.push("Stop belongs above the recent 15m swing high, sized with ATR.");

  let classification: SetupClass = "INVALID_SETUP";
  const bearish1h = s1.lowerHigh && below1;
  const contextOk = below4 || s4.lowerHigh;
  const momentumOk = (rsi15 == null || (rsi15 >= 30 && rsi15 <= 62)) && !!macd15 && macd15.hist < 0;
  if (reject.length > 0) classification = "NO_TRADE";
  else if (bearish1h && contextOk && (rejected || momentumOk) && confirmation.length >= 2) {
    classification = "CONFIRMED_SHORT_SETUP";
  } else if (bearish1h || (below1 && momentumOk)) {
    classification = "DEVELOPING_SHORT_SETUP";
    reject.push("Structure is incomplete. Wait for the 15m rejection or 4h alignment.");
  } else {
    classification = "INVALID_SETUP";
    reject.push("1h structure does not support a short.");
  }

  return {
    agent: "technical",
    symbol: quote.symbol,
    mark: quote.mark,
    classification,
    structure,
    entryConditions: entry,
    confirmation,
    invalidation,
    rejectReasons: reject,
    atr: atr15,
    rsi15,
    analysedAt: new Date(now).toISOString(),
  };
}
