export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

export function finite(n: unknown): number | null {
  const v = typeof n === "number" ? n : typeof n === "string" ? Number(n) : NaN;
  return Number.isFinite(v) ? v : null;
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

export function stdev(values: number[]): number {
  if (values.length < 2) return 0;
  const m = values.reduce((a, b) => a + b, 0) / values.length;
  const v = values.reduce((a, b) => a + (b - m) ** 2, 0) / values.length;
  return Math.sqrt(v);
}

export function percentileRank(value: number, sample: number[]): number {
  if (sample.length === 0) return 0;
  const below = sample.filter((n) => n <= value).length;
  return below / sample.length;
}

export function roundTo(n: number, tick: number): number {
  if (!(tick > 0)) return n;
  return Math.round(n / tick) * tick;
}

export function spreadBps(bid: number, ask: number): number | null {
  if (!(bid > 0) || !(ask > 0) || ask < bid) return null;
  const mid = (bid + ask) / 2;
  if (!(mid > 0)) return null;
  return ((ask - bid) / mid) * 10_000;
}

/** Delta timestamps arrive as microseconds, milliseconds, or seconds. */
export function tickerTimeMs(timestamp: number): number {
  if (timestamp > 1e14) return timestamp / 1000;
  if (timestamp < 1e11) return timestamp * 1000;
  return timestamp;
}
