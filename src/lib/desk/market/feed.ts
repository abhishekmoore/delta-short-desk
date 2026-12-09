import type { RawTicker } from "../universe.ts";

/**
 * Public Delta Exchange India market socket.
 * Docs: https://docs.delta.exchange/ websocket section, read 2026-12-09.
 * Production public endpoint: wss://public-socket.india.delta.exchange
 * The legacy private socket wss://socket.india.delta.exchange was scheduled
 * for removal on 31 July 2026. Channel name on the public socket is "ticker"
 * (migrated from v2/ticker). No API key. This feed never places an order.
 *
 * Ticker frames use short keys. m is mark_price, s and sy are the symbol,
 * ts is microseconds. Heartbeat is {"type":"enable_heartbeat"} after connect.
 * The server sends {"type":"heartbeat"} about every 30s. Missed for 35s means
 * the socket is stale and must reconnect.
 */

export const INDIA_PUBLIC_WS = "wss://public-socket.india.delta.exchange";
export const HEARTBEAT_STALE_MS = 35_000;
export const TICK_STALE_MS = 15_000;

export type MarketTick = {
  symbol: string;
  mark: number;
  bid: number | null;
  ask: number | null;
  spot: number | null;
  timestampMs: number;
};

export type MarketFeedState = "down" | "connecting" | "live" | "stale";

export type MarketFeedStatus = {
  state: MarketFeedState;
  url: string;
  subscribed: string[];
  lastMessageAt: number | null;
  lastHeartbeatAt: number | null;
  lastError: string | null;
  usingRestFallback: boolean;
};

type SocketLike = {
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: { data?: unknown }) => void): void;
};

export function reconnectDelayMs(attempt: number): number {
  const step = Math.max(0, Math.min(5, Math.floor(attempt)));
  return Math.min(30_000, 1_000 * 2 ** step);
}

function num(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Microseconds, milliseconds, or seconds to milliseconds. */
export function frameTimeMs(timestamp: number): number | null {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  if (timestamp > 1e14) return timestamp / 1000;
  if (timestamp < 1e11) return timestamp * 1000;
  return timestamp;
}

export function parseTickerFrame(data: unknown): { heartbeat: boolean; ticks: MarketTick[] } | null {
  let body = data;
  if (typeof data === "string") {
    try {
      body = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!body || typeof body !== "object") return null;
  const row = body as Record<string, unknown>;
  if (row.type === "heartbeat") return { heartbeat: true, ticks: [] };
  if (row.type !== "ticker") return { heartbeat: false, ticks: [] };
  const timestampMs = frameTimeMs(Number(row.ts));
  if (timestampMs == null) return null;
  const spot = num(row.sp);
  const ticks: MarketTick[] = [];
  const items = Array.isArray(row.d) ? row.d : [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const tick = item as Record<string, unknown>;
    const symbol = String(tick.s ?? row.sy ?? "").toUpperCase();
    const mark = num(tick.m);
    if (!symbol || mark == null || !(mark > 0)) continue;
    const quotes = Array.isArray(tick.q) ? tick.q : [];
    ticks.push({
      symbol,
      mark,
      ask: num(quotes[0]),
      bid: num(quotes[2]),
      spot,
      timestampMs,
    });
  }
  return { heartbeat: false, ticks };
}

export function tickIsFresh(tick: MarketTick, now: number): boolean {
  const age = now - tick.timestampMs;
  return age >= -5_000 && age <= TICK_STALE_MS;
}

type FeedOptions = {
  url?: string;
  symbols?: string[];
  now?: () => number;
  socketFactory?: (url: string) => SocketLike;
  schedule?: (fn: () => void, ms: number) => () => void;
};

export class IndiaMarketFeed {
  private socket: SocketLike | null = null;
  private attempt = 0;
  private stopped = true;
  private cancelRetry: (() => void) | null = null;
  private cancelWatch: (() => void) | null = null;
  private readonly ticks = new Map<string, MarketTick>();
  private lastMessageAt: number | null = null;
  private lastHeartbeatAt: number | null = null;
  private lastError: string | null = null;
  private connecting = false;
  private readonly url: string;
  private readonly symbols: string[];
  private readonly now: () => number;
  private readonly socketFactory: (url: string) => SocketLike;
  private readonly schedule: (fn: () => void, ms: number) => () => void;

  constructor(options: FeedOptions = {}) {
    this.url = options.url ?? INDIA_PUBLIC_WS;
    this.symbols = options.symbols ?? ["all"];
    this.now = options.now ?? Date.now;
    this.socketFactory =
      options.socketFactory ??
      ((url) => {
        const socket = new WebSocket(url);
        return {
          send: (data) => socket.send(data),
          close: () => socket.close(),
          addEventListener: (type, listener) => {
            socket.addEventListener(type, (event) => {
              listener({ data: "data" in event ? (event as MessageEvent).data : undefined });
            });
          },
        };
      });
    this.schedule =
      options.schedule ??
      ((fn, ms) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      });
  }

  start(): void {
    if (!this.stopped && (this.socket || this.connecting)) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.cancelRetry?.();
    this.cancelRetry = null;
    this.cancelWatch?.();
    this.cancelWatch = null;
    this.connecting = false;
    this.socket?.close();
    this.socket = null;
  }

  status(now = this.now()): MarketFeedStatus {
    const last = Math.max(this.lastHeartbeatAt ?? 0, this.lastMessageAt ?? 0);
    const heartbeatStale = last > 0 && now - last > HEARTBEAT_STALE_MS;
    let state: MarketFeedState = "down";
    if (this.connecting) state = "connecting";
    else if (this.socket && heartbeatStale) state = "stale";
    else if (this.socket) state = "live";
    return {
      state,
      url: this.url,
      subscribed: [...this.symbols],
      lastMessageAt: this.lastMessageAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
      lastError: this.stopped && !this.socket ? this.lastError ?? "Market socket has not been started." : this.lastError,
      usingRestFallback: state !== "live",
    };
  }

  freshTicks(now = this.now()): MarketTick[] {
    if (this.status(now).state !== "live") return [];
    return [...this.ticks.values()].filter((tick) => tickIsFresh(tick, now));
  }

  freshMark(symbol: string, now = this.now()): MarketTick | null {
    const tick = this.ticks.get(symbol.toUpperCase());
    if (!tick || !tickIsFresh(tick, now)) return null;
    if (this.status(now).state !== "live") return null;
    return tick;
  }

  private connect(): void {
    this.connecting = true;
    let socket: SocketLike;
    try {
      socket = this.socketFactory(this.url);
    } catch (error) {
      this.connecting = false;
      this.lastError = error instanceof Error ? error.message : "Market socket failed to open.";
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.addEventListener("open", () => {
      this.connecting = false;
      this.attempt = 0;
      this.lastError = null;
      this.lastMessageAt = this.now();
      socket.send(JSON.stringify({ type: "enable_heartbeat" }));
      socket.send(
        JSON.stringify({
          type: "subscribe",
          payload: { channels: [{ name: "ticker", symbols: this.symbols }] },
        }),
      );
      this.armWatchdog();
    });
    socket.addEventListener("message", (event) => {
      this.lastMessageAt = this.now();
      this.armWatchdog();
      const parsed = parseTickerFrame(event.data);
      if (!parsed) return;
      if (parsed.heartbeat) this.lastHeartbeatAt = this.now();
      for (const tick of parsed.ticks) this.ticks.set(tick.symbol, tick);
    });
    socket.addEventListener("close", () => {
      this.connecting = false;
      if (this.socket === socket) this.socket = null;
      this.scheduleReconnect();
    });
    socket.addEventListener("error", () => {
      this.lastError = "Market socket error. REST tickers remain the fallback. No order was sent.";
    });
  }

  private armWatchdog(): void {
    this.cancelWatch?.();
    this.cancelWatch = this.schedule(() => {
      this.cancelWatch = null;
      if (this.stopped || !this.socket) return;
      const now = this.now();
      const last = Math.max(this.lastHeartbeatAt ?? 0, this.lastMessageAt ?? 0);
      if (last > 0 && now - last > HEARTBEAT_STALE_MS) {
        this.lastError = "Market socket heartbeat is stale. Reconnecting. No order was sent.";
        this.socket.close();
        return;
      }
      this.armWatchdog();
    }, HEARTBEAT_STALE_MS);
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.cancelRetry?.();
    const wait = reconnectDelayMs(this.attempt);
    this.attempt += 1;
    this.cancelRetry = this.schedule(() => {
      if (!this.stopped) this.connect();
    }, wait);
  }
}

let active: IndiaMarketFeed | null = null;

export function startIndiaMarketFeed(): IndiaMarketFeed {
  if (!active) active = new IndiaMarketFeed();
  active.start();
  return active;
}

export function stopIndiaMarketFeed(): void {
  active?.stop();
}

export function marketFeedStatus(): MarketFeedStatus {
  if (!active) {
    return {
      state: "down",
      url: INDIA_PUBLIC_WS,
      subscribed: [],
      lastMessageAt: null,
      lastHeartbeatAt: null,
      lastError: "Market socket has not been started.",
      usingRestFallback: true,
    };
  }
  return active.status();
}

export function overlaySocketMarks(rows: RawTicker[], now: number, feed: IndiaMarketFeed | null = active): RawTicker[] {
  if (!feed) return rows;
  return rows.map((row) => {
    const symbol = String(row.symbol ?? "").toUpperCase();
    const tick = symbol ? feed.freshMark(symbol, now) : null;
    if (!tick) return row;
    return { ...row, mark_price: String(tick.mark), timestamp: tick.timestampMs };
  });
}

export function socketTickerFallback(now: number, feed: IndiaMarketFeed | null = active): RawTicker[] {
  if (!feed) return [];
  return feed.freshTicks(now).map((tick) => ({
    symbol: tick.symbol,
    mark_price: String(tick.mark),
    timestamp: tick.timestampMs,
    ...(tick.bid != null || tick.ask != null
      ? { quotes: { best_bid: tick.bid == null ? undefined : String(tick.bid), best_ask: tick.ask == null ? undefined : String(tick.ask) } }
      : {}),
  }));
}
