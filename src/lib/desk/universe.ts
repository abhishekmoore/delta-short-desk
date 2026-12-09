import { finite, spreadBps, tickerTimeMs } from "./math.ts";
import { applySpec, type ContractSpec } from "./specs.ts";
import type { DeskConfig, Exclusion, Quote } from "./types.ts";

export type RawTicker = Record<string, unknown>;

function str(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

const HARD_EXCLUDED = new Set(["BTCUSD", "ETHUSD"]);

/**
 * Eligible set = live Delta perpetual contracts that clear liquidity, spread,
 * and freshness checks. BTCUSD and ETHUSD are hard-excluded.
 * There is no symbol whitelist.
 */
export function selectUniverse(
  raw: RawTicker[],
  now: number,
  config: DeskConfig,
  specs?: Map<string, ContractSpec>,
): { eligible: Quote[]; excluded: Exclusion[] } {
  const eligible: Quote[] = [];
  const excluded: Exclusion[] = [];

  for (const row of raw) {
    const symbol = str(row.symbol).toUpperCase();
    if (!symbol) continue;

    // Hard exclusion per live-only specification
    if (HARD_EXCLUDED.has(symbol)) {
      excluded.push({ symbol, reason: "hard excluded (BTCUSD/ETHUSD)" });
      continue;
    }

    const contract = str(row.contract_type);
    if (contract !== "perpetual_futures") {
      excluded.push({ symbol, reason: `not a perpetual (${contract || "unknown"})` });
      continue;
    }
    const status = str(row.product_trading_status) || "operational";
    if (status !== "operational") {
      excluded.push({ symbol, reason: `status ${status}` });
      continue;
    }
    if (!/USD[T]?$/.test(symbol)) {
      excluded.push({ symbol, reason: "quote currency is not USD or USDT" });
      continue;
    }
    const mark = finite(row.mark_price);
    const bid = finite((row.quotes as { best_bid?: unknown } | undefined)?.best_bid);
    const ask = finite((row.quotes as { best_ask?: unknown } | undefined)?.best_ask);
    if (mark == null || mark <= 0) {
      excluded.push({ symbol, reason: "missing mark price" });
      continue;
    }
    if (bid == null || ask == null) {
      excluded.push({ symbol, reason: "missing bid or ask" });
      continue;
    }
    const spread = spreadBps(bid, ask);
    if (spread == null) {
      excluded.push({ symbol, reason: "crossed or empty book" });
      continue;
    }
    if (spread > config.maxSpreadBps) {
      excluded.push({ symbol, reason: `spread ${spread.toFixed(1)} bps` });
      continue;
    }
    const turnover = finite(row.turnover_usd) ?? 0;
    if (turnover < config.minTurnoverUsd) {
      excluded.push({ symbol, reason: "turnover below minimum" });
      continue;
    }
    const tsRaw = finite(row.timestamp);
    if (tsRaw == null) {
      excluded.push({ symbol, reason: "missing ticker timestamp" });
      continue;
    }
    const timestampMs = tickerTimeMs(tsRaw);
    const age = now - timestampMs;
    if (!Number.isFinite(age) || age < -5_000 || age > config.maxDataAgeMs) {
      excluded.push({ symbol, reason: `stale ticker (${Number.isFinite(age) ? Math.round(age / 1000) : "invalid"}s)` });
      continue;
    }
    const contractValue = finite(row.contract_value);
    if (contractValue == null || contractValue <= 0) {
      excluded.push({ symbol, reason: "missing contract value" });
      continue;
    }
    const spec = specs?.get(symbol);
    if (!spec) {
      excluded.push({ symbol, reason: "product spec not loaded" });
      continue;
    }
    if (!spec.tradable) {
      excluded.push({ symbol, reason: spec.reason ?? "contract spec is not tradable" });
      continue;
    }
    const high = finite(row.mark_high_24h) ?? mark;
    const low = finite(row.mark_low_24h) ?? mark;
    const tagsRaw = row.tags;
    const tags = Array.isArray(tagsRaw) ? tagsRaw.map((t) => str(t)).filter(Boolean) : [];
    eligible.push(
      applySpec(
        {
          symbol,
          productId: finite(row.product_id) ?? 0,
          mark,
          bid,
          ask,
          change24h: finite(row.mark_change_24h) ?? 0,
          turnoverUsd: turnover,
          oiUsd: finite(row.oi_value_usd) ?? 0,
          oiChange6hUsd: finite(row.oi_change_usd_6h) ?? 0,
          volume: finite(row.volume) ?? 0,
          high24: high,
          low24: low,
          funding: finite(row.funding_rate) ?? 0,
          timestampMs,
          contractValue,
          tickSize: finite(row.tick_size) ?? spec.tickSize,
          description: str(row.description),
          tags,
          spreadBps: spread,
          notionalType: "unknown",
          maxExchangeLeverage: 1,
          positionSizeLimit: null,
          minOrderSize: 1,
          tradable: false,
          tradableReason: null,
          feeBps: config.feeBps,
        },
        spec,
        config.feeBps,
      ),
    );
  }

  eligible.sort((a, b) => b.turnoverUsd - a.turnoverUsd);
  return { eligible, excluded };
}

/**
 * Quotes for open shorts. Wide spreads stay. Missing, stale, or timestamp-less
 * rows are omitted so the caller can mark the position UNVERIFIED.
 */
export function buildManagementQuotes(
  raw: RawTicker[],
  symbols: Set<string>,
  now: number,
  maxAgeMs: number,
): Map<string, Quote> {
  const out = new Map<string, Quote>();
  if (symbols.size === 0) return out;
  for (const row of raw) {
    const symbol = str(row.symbol).toUpperCase();
    if (!symbols.has(symbol)) continue;
    const mark = finite(row.mark_price);
    const bid = finite((row.quotes as { best_bid?: unknown } | undefined)?.best_bid);
    const ask = finite((row.quotes as { best_ask?: unknown } | undefined)?.best_ask);
    if (mark == null || !(mark > 0)) continue;
    const tsRaw = finite(row.timestamp);
    if (tsRaw == null) continue;
    const timestampMs = tickerTimeMs(tsRaw);
    const age = now - timestampMs;
    if (!Number.isFinite(age) || age < -5_000 || age > maxAgeMs) continue;
    const spread = bid != null && ask != null ? spreadBps(bid, ask) : null;
    out.set(symbol, {
      symbol,
      productId: finite(row.product_id) ?? 0,
      mark,
      bid: bid != null && bid > 0 ? bid : mark,
      ask: ask != null && ask > 0 ? ask : mark,
      change24h: finite(row.mark_change_24h) ?? 0,
      turnoverUsd: finite(row.turnover_usd) ?? 0,
      oiUsd: finite(row.oi_value_usd) ?? 0,
      oiChange6hUsd: finite(row.oi_change_usd_6h) ?? 0,
      volume: finite(row.volume) ?? 0,
      high24: finite(row.mark_high_24h) ?? mark,
      low24: finite(row.mark_low_24h) ?? mark,
      funding: finite(row.funding_rate) ?? 0,
      timestampMs,
      contractValue: finite(row.contract_value) ?? 1,
      tickSize: finite(row.tick_size) ?? 0,
      description: str(row.description),
      tags: [],
      spreadBps: spread ?? 0,
      notionalType: "management",
      maxExchangeLeverage: 1,
      positionSizeLimit: null,
      minOrderSize: 1,
      tradable: false,
      tradableReason: "management quote, not a discovery candidate",
      feeBps: 0,
    });
  }
  return out;
}

export function oldestQuoteAge(quotes: Quote[], now: number): number | null {
  if (quotes.length === 0) return null;
  return Math.max(...quotes.map((q) => Math.max(0, now - q.timestampMs)));
}
