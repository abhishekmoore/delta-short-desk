import { sanitizePublicText } from "../../auth/admin-policy.ts";

/**
 * The worker publishes this snapshot into desk_runtime.
 * The health route reads that row. It does not read the in-process socket.
 * The SSR bundle and the worker bundle do not share module state.
 *
 * A live publication still needs a fresh tick. An open socket is not enough.
 * A publication older than the report budget is down, including after a crash.
 */

export const PUBLISHED_TICK_STALE_MS = 15_000;
export const MARKET_REPORT_STALE_MS = 35_000;
export const MARKET_PUBLISH_HEARTBEAT_MS = 10_000;
export const MARKET_PUBLISH_INTERVAL_MS = 2_000;

export type MarketFeedState = "down" | "connecting" | "live" | "stale";

export type MarketStatusInput = {
  state: MarketFeedState;
  lastTickAt: number | null;
  lastError: string | null;
};

export type MarketPublicationRow = {
  state: string | null;
  tickAt: string | null;
  error: string | null;
  reportedAt: string | null;
};

export type PublishedMarket = {
  state: MarketFeedState;
  tickAt: string | null;
  error: string | null;
};

export type ObservedMarket = PublishedMarket & { fresh: boolean };

export function sanitizeMarketError(text: string | null | undefined): string | null {
  if (!text || !text.trim()) return null;
  const cleaned = sanitizePublicText(text);
  if (!cleaned || cleaned === "Health check failed.") return "Market socket failed. No order was sent.";
  return cleaned;
}

export function marketPublication(input: MarketStatusInput): PublishedMarket {
  const tickAt =
    input.lastTickAt != null && Number.isFinite(input.lastTickAt) ? new Date(input.lastTickAt).toISOString() : null;
  return {
    state: input.state,
    tickAt,
    error: sanitizeMarketError(input.lastError),
  };
}

function knownState(value: string | null): MarketFeedState | null {
  if (value === "down" || value === "connecting" || value === "live" || value === "stale") return value;
  return null;
}

/**
 * Health's view of the row the worker wrote.
 * Live is kept only when the tick time is inside the same freshness window the socket uses.
 */
export function observePublishedMarket(row: MarketPublicationRow | null, now: number): ObservedMarket {
  if (!row || !row.reportedAt) {
    return {
      state: "down",
      tickAt: row?.tickAt ?? null,
      error: "Market status has not been published.",
      fresh: false,
    };
  }
  const reported = Date.parse(row.reportedAt);
  const state = knownState(row.state);
  if (!Number.isFinite(reported) || now - reported > MARKET_REPORT_STALE_MS || !state) {
    return {
      state: "down",
      tickAt: row.tickAt,
      error: "Market status publication is stale. No order was sent.",
      fresh: false,
    };
  }
  if (state === "live") {
    const tick = row.tickAt ? Date.parse(row.tickAt) : Number.NaN;
    const age = now - tick;
    if (!Number.isFinite(tick) || age > PUBLISHED_TICK_STALE_MS || age < -5_000) {
      return {
        state: "stale",
        tickAt: row.tickAt,
        error: row.error,
        fresh: false,
      };
    }
    return { state: "live", tickAt: row.tickAt, error: row.error, fresh: true };
  }
  return { state, tickAt: row.tickAt, error: row.error, fresh: false };
}

export function createMarketPublisher(options: {
  read: () => MarketStatusInput;
  write: (row: PublishedMarket) => Promise<void>;
  now?: () => number;
  heartbeatMs?: number;
}) {
  const now = options.now ?? Date.now;
  const heartbeatMs = options.heartbeatMs ?? MARKET_PUBLISH_HEARTBEAT_MS;
  let lastKey = "";
  let lastWriteAt = 0;
  let running = false;
  let queued = false;

  return {
    async tick(): Promise<void> {
      queued = true;
      if (running) return;
      running = true;
      try {
        while (queued) {
          queued = false;
          const row = marketPublication(options.read());
          const key = `${row.state}\n${row.error ?? ""}`;
          const at = now();
          if (key === lastKey && at - lastWriteAt < heartbeatMs) continue;
          await options.write(row);
          lastKey = key;
          lastWriteAt = at;
        }
      } finally {
        running = false;
      }
    },
  };
}
