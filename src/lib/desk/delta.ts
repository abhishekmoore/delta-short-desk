import { withRetry } from "./graph.ts";
import type { Candle } from "./types.ts";
import type { RawTicker } from "./universe.ts";

async function getJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(`Delta ${response.status} for ${url}`);
  return response.json();
}

export async function fetchProducts(apiBase: string): Promise<Record<string, unknown>[]> {
  const url = `${apiBase.replace(/\/$/, "")}/v2/products?contract_types=perpetual_futures&states=live`;
  const body = await withRetry(() => getJson(url), 2, "Delta products");
  if (!body || typeof body !== "object" || !("result" in body) || !Array.isArray(body.result)) {
    throw new Error("Delta products payload was not a result list.");
  }
  return body.result as Record<string, unknown>[];
}

export async function fetchTickers(apiBase: string): Promise<RawTicker[]> {
  const url = `${apiBase.replace(/\/$/, "")}/v2/tickers`;
  const body = await withRetry(() => getJson(url), 2, "Delta tickers");
  if (!body || typeof body !== "object" || !("result" in body) || !Array.isArray(body.result)) {
    throw new Error("Delta tickers payload was not a result list.");
  }
  return body.result as RawTicker[];
}

export async function fetchCandles(
  apiBase: string,
  symbol: string,
  resolution: "15m" | "1h" | "4h",
  now: number,
): Promise<Candle[]> {
  const seconds = resolution === "15m" ? 15 * 60 : resolution === "1h" ? 3600 : 4 * 3600;
  const end = Math.floor(now / 1000);
  const start = end - seconds * 80;
  const url = `${apiBase.replace(/\/$/, "")}/v2/history/candles?resolution=${resolution}&symbol=${encodeURIComponent(symbol)}&start=${start}&end=${end}`;
  const body = await withRetry(() => getJson(url), 2, `Delta candles ${symbol} ${resolution}`);
  if (!body || typeof body !== "object" || !("result" in body) || !Array.isArray(body.result)) {
    throw new Error(`Delta candles payload missing for ${symbol}.`);
  }
  const candles: Candle[] = [];
  for (const row of body.result) {
    if (!row || typeof row !== "object") continue;
    const bar = row as Record<string, unknown>;
    const time = Number(bar.time);
    const open = Number(bar.open);
    const high = Number(bar.high);
    const low = Number(bar.low);
    const close = Number(bar.close);
    const volume = Number(bar.volume ?? 0);
    if (![time, open, high, low, close].every(Number.isFinite)) continue;
    candles.push({ time, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 });
  }
  candles.sort((a, b) => a.time - b.time);
  return candles;
}
