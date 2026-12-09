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
 * the socket is stale and must reconnect. A socket that never opens is closed
 * after the same 35s and reconnected.
 *
 * symbols ["all"] was probed on 2026-12-09. The server acknowledged it and
 * sent heartbeats, but no ticker frame arrived in 20s. Named symbols did.
 * This feed therefore subscribes to explicit symbols from the REST universe,
 * not ["all"].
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
  /** Exchange timestamp of the newest accepted tick. Not the time the socket opened. */
  lastTickAt: number | null;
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

/** Public market socket only. A bad value keeps the India endpoint. No credentials. */
export function marketSocketUrl(env: Record<string, string | undefined> = process.env): string {
  const raw = env.SHORTLINE_MARKET_WS?.trim() ?? "";
  if (!raw) return INDIA_PUBLIC_WS;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return INDIA_PUBLIC_WS;
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") return INDIA_PUBLIC_WS;
  if (url.username || url.password) return INDIA_PUBLIC_WS;
  return url.href;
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
  private epoch = 0;
  private stopped = true;
  private cancelRetry: (() => void) | null = null;
  private cancelWatch: (() => void) | null = null;
  private readonly ticks = new Map<string, MarketTick>();
  private lastMessageAt: number | null = null;
  private lastHeartbeatAt: number | null = null;
  private lastTickAt: number | null = null;
  private lastError: string | null = null;
  private connecting = false;
  private opened = false;
  private statusListener: (() => void) | null = null;
  private readonly url: string;
  private symbols: string[];
  private readonly now: () => number;
  private readonly socketFactory: (url: string) => SocketLike;
  private readonly schedule: (fn: () => void, ms: number) => () => void;

  constructor(options: FeedOptions = {}) {
    this.url = options.url ?? INDIA_PUBLIC_WS;
    this.symbols = [...(options.symbols ?? [])];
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

  /** Worker-only. The listener publishes status. It must not place an order. */
  setStatusListener(listener: (() => void) | null): void {
    this.statusListener = listener;
  }

  private notifyStatus(): void {
    const listener = this.statusListener;
    if (!listener) return;
    try {
      listener();
    } catch {
      // Publication failure stays in the publisher. The socket stays up.
    }
  }

  stop(): void {
    this.stopped = true;
    this.epoch += 1;
    this.cancelRetry?.();
    this.cancelRetry = null;
    this.cancelWatch?.();
    this.cancelWatch = null;
    this.connecting = false;
    this.opened = false;
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.notifyStatus();
  }

  status(now = this.now()): MarketFeedStatus {
    const last = Math.max(this.lastHeartbeatAt ?? 0, this.lastMessageAt ?? 0);
    const heartbeatStale = last > 0 && now - last > HEARTBEAT_STALE_MS;
    const fresh = this.opened && [...this.ticks.values()].some((tick) => tickIsFresh(tick, now));
    const tickStale =
      this.opened &&
      this.lastTickAt != null &&
      !fresh &&
      now - this.lastTickAt > TICK_STALE_MS;
    let state: MarketFeedState = "down";
    if (this.socket && this.opened && (heartbeatStale || tickStale)) state = "stale";
    else if (this.socket && fresh) state = "live";
    else if (this.socket || this.connecting) state = "connecting";
    return {
      state,
      url: this.url,
      subscribed: [...this.symbols],
      lastMessageAt: this.lastMessageAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
      lastTickAt: this.lastTickAt,
      lastError: this.stopped && !this.socket ? this.lastError ?? "Market socket has not been started." : this.lastError,
      usingRestFallback: state !== "live",
    };
  }

  freshTicks(now = this.now()): MarketTick[] {
    if (this.status(now).state !== "live") return [];
    return [...this.ticks.values()].filter((tick) => tickIsFresh(tick, now));
  }

  setSymbols(next: string[]): void {
    const symbols = [...new Set(next.map((symbol) => symbol.toUpperCase()).filter((symbol) => symbol.length > 0))].sort();
    if (symbols.length === 0 || symbols.join("\n") === this.symbols.join("\n")) return;
    const previous = this.symbols;
    this.symbols = symbols;
    if (!this.opened || !this.socket) return;
    if (previous.length > 0) {
      this.socket.send(
        JSON.stringify({
          type: "unsubscribe",
          payload: { channels: [{ name: "ticker", symbols: previous }] },
        }),
      );
    }
    this.socket.send(
      JSON.stringify({
        type: "subscribe",
        payload: { channels: [{ name: "ticker", symbols }] },
      }),
    );
  }

  freshMark(symbol: string, now = this.now()): MarketTick | null {
    const tick = this.ticks.get(symbol.toUpperCase());
    if (!tick || !tickIsFresh(tick, now)) return null;
    if (this.status(now).state !== "live") return null;
    return tick;
  }

  private connect(): void {
    if (this.stopped) return;
    this.epoch += 1;
    const epoch = this.epoch;
    this.connecting = true;
    this.opened = false;
    const previous = this.socket;
    this.socket = null;
    if (previous) previous.close();
    let socket: SocketLike;
    try {
      socket = this.socketFactory(this.url);
    } catch (error) {
      if (epoch !== this.epoch || this.stopped) return;
      this.connecting = false;
      this.lastError = error instanceof Error ? error.message : "Market socket failed to open.";
      this.scheduleReconnect();
      this.notifyStatus();
      return;
    }
    if (epoch !== this.epoch || this.stopped) {
      socket.close();
      return;
    }
    this.socket = socket;
    const current = () => epoch === this.epoch && this.socket === socket;
    this.armWatchdog();
    this.notifyStatus();
    socket.addEventListener("open", () => {
      if (!current()) return;
      this.connecting = false;
      this.opened = true;
      this.attempt = 0;
      this.lastError = null;
      this.lastMessageAt = this.now();
      socket.send(JSON.stringify({ type: "enable_heartbeat" }));
      if (this.symbols.length > 0) {
        socket.send(
          JSON.stringify({
            type: "subscribe",
            payload: { channels: [{ name: "ticker", symbols: this.symbols }] },
          }),
        );
      }
      this.armWatchdog();
      this.notifyStatus();
    });
    socket.addEventListener("message", (event) => {
      if (!current()) return;
      this.lastMessageAt = this.now();
      this.armWatchdog();
      const parsed = parseTickerFrame(event.data);
      if (!parsed) return;
      if (parsed.heartbeat) this.lastHeartbeatAt = this.now();
      for (const tick of parsed.ticks) {
        this.ticks.set(tick.symbol, tick);
        if (this.lastTickAt == null || tick.timestampMs >= this.lastTickAt) this.lastTickAt = tick.timestampMs;
      }
      if (parsed.heartbeat || parsed.ticks.length > 0) this.notifyStatus();
    });
    socket.addEventListener("close", () => {
      if (epoch !== this.epoch) return;
      this.connecting = false;
      this.opened = false;
      if (this.socket === socket) this.socket = null;
      this.scheduleReconnect();
      this.notifyStatus();
    });
    socket.addEventListener("error", () => {
      if (epoch !== this.epoch) return;
      this.lastError = "Market socket error. REST tickers remain the fallback. No order was sent.";
      this.notifyStatus();
    });
  }

  private armWatchdog(): void {
    this.cancelWatch?.();
    this.cancelWatch = this.schedule(() => {
      this.cancelWatch = null;
      if (this.stopped || !this.socket) return;
      const now = this.now();
      const last = Math.max(this.lastHeartbeatAt ?? 0, this.lastMessageAt ?? 0);
      const silent = !this.opened || (last > 0 && now - last > HEARTBEAT_STALE_MS);
      if (silent) {
        this.lastError = this.opened
          ? "Market socket heartbeat is stale. Reconnecting. No order was sent."
          : "Market socket did not open. REST tickers remain the fallback. No order was sent.";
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
  if (!active) active = new IndiaMarketFeed({ url: marketSocketUrl() });
  active.start();
  return active;
}

export function setIndiaMarketSymbols(symbols: string[]): void {
  active?.setSymbols(symbols);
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
      lastTickAt: null,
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
