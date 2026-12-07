import { finite, spreadBps, tickerTimeMs } from "./math.ts";
import type { DeskConfig, Exclusion, Quote } from "./types.ts";

export type RawTicker = Record<string, unknown>;

function str(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

/**
 * Eligible set = live Delta perpetual contracts that clear liquidity, spread,
 * and freshness checks. There is no symbol whitelist and no BTC/ETH dependency.
 */
export function selectUniverse(
  raw: RawTicker[],
  now: number,
  config: DeskConfig,
): { eligible: Quote[]; excluded: Exclusion[] } {
  const eligible: Quote[] = [];
  const excluded: Exclusion[] = [];

  for (const row of raw) {
    const symbol = str(row.symbol).toUpperCase();
    if (!symbol) continue;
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
    const timestampMs = tsRaw == null ? now : tickerTimeMs(tsRaw);
    const age = now - timestampMs;
    if (age > config.maxDataAgeMs) {
      excluded.push({ symbol, reason: `stale ticker (${Math.round(age / 1000)}s)` });
      continue;
    }
    const contractValue = finite(row.contract_value);
    if (contractValue == null || contractValue <= 0) {
      excluded.push({ symbol, reason: "missing contract value" });
      continue;
    }
    const high = finite(row.mark_high_24h) ?? mark;
    const low = finite(row.mark_low_24h) ?? mark;
    const tagsRaw = row.tags;
    const tags = Array.isArray(tagsRaw) ? tagsRaw.map((t) => str(t)).filter(Boolean) : [];
    eligible.push({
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
      tickSize: finite(row.tick_size) ?? 0,
      description: str(row.description),
      tags,
      spreadBps: spread,
    });
  }

  eligible.sort((a, b) => b.turnoverUsd - a.turnoverUsd);
  return { eligible, excluded };
}
