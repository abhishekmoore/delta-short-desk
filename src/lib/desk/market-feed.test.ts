import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HEARTBEAT_STALE_MS,
  IndiaMarketFeed,
  TICK_STALE_MS,
  frameTimeMs,
  marketSocketUrl,
  overlaySocketMarks,
  parseTickerFrame,
  reconnectDelayMs,
  socketTickerFallback,
} from "./market/feed.ts";

type Listener = (event: { data?: unknown }) => void;

class FakeSocket {
  sent: string[] = [];
  listeners: Record<"open" | "message" | "close" | "error", Listener[]> = {
    open: [],
    message: [],
    close: [],
    error: [],
  };
  closed = false;
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    for (const listener of this.listeners.close) listener({});
  }
  addEventListener(type: "open" | "message" | "close" | "error", listener: Listener): void {
    this.listeners[type].push(listener);
  }
  emitOpen(): void {
    for (const listener of this.listeners.open) listener({});
  }
  emitMessage(data: string): void {
    for (const listener of this.listeners.message) listener({ data });
  }
}

test("ticker frames use the public short keys and reject a bad timestamp", () => {
  assert.equal(frameTimeMs(1_700_000_000_000_000), 1_700_000_000_000);
  assert.equal(frameTimeMs(1_700_000_000_000), 1_700_000_000_000);
  assert.equal(frameTimeMs(1_700_000_000), 1_700_000_000_000);
  assert.equal(parseTickerFrame("not-json"), null);
  const beat = parseTickerFrame('{"type":"heartbeat"}');
  assert.deepEqual(beat, { heartbeat: true, ticks: [] });
  const tick = parseTickerFrame(
    JSON.stringify({
      type: "ticker",
      sy: "BTCUSD",
      ts: 1_700_000_000_000_000,
      sp: "100",
      d: [{ s: "BTCUSD", m: "101.5", q: ["102", "1", "101", "2", "101.5"] }],
    }),
  );
  assert.equal(tick?.heartbeat, false);
  assert.equal(tick?.ticks[0]?.symbol, "BTCUSD");
  assert.equal(tick?.ticks[0]?.mark, 101.5);
  assert.equal(tick?.ticks[0]?.ask, 102);
  assert.equal(tick?.ticks[0]?.bid, 101);
  assert.equal(parseTickerFrame(JSON.stringify({ type: "ticker" })), null);
  assert.equal(reconnectDelayMs(0), 1000);
  assert.equal(reconnectDelayMs(5), 30_000);
  assert.equal(reconnectDelayMs(9), 30_000);
});

test("the public socket subscribes, restores the subscription, and never sends an order", () => {
  const sockets: FakeSocket[] = [];
  const queued: { fn: () => void; ms: number }[] = [];
  let now = 1_700_000_000_000;
  const feed = new IndiaMarketFeed({
    url: "wss://public-socket.india.delta.exchange",
    symbols: ["BTCUSD"],
    now: () => now,
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    schedule: (fn, ms) => {
      const row = { fn, ms, live: true };
      queued.push(row);
      return () => {
        row.live = false;
      };
    },
  });
  feed.start();
  assert.equal(sockets.length, 1);
  assert.equal(feed.status().state, "connecting");
  sockets[0]?.emitOpen();
  assert.equal(feed.status().state, "connecting");
  const sent = sockets[0]?.sent ?? [];
  assert.equal(sent[0], JSON.stringify({ type: "enable_heartbeat" }));
  assert.equal(
    sent[1],
    JSON.stringify({ type: "subscribe", payload: { channels: [{ name: "ticker", symbols: ["BTCUSD"] }] } }),
  );
  assert.equal(sent.some((row) => row.includes("\"order\"") || row.includes("api-key")), false);
  sockets[0]?.emitMessage(
    JSON.stringify({
      type: "ticker",
      ts: now * 1000,
      d: [{ s: "BTCUSD", m: "100", q: ["100.1", "1", "99.9", "1"] }],
    }),
  );
  sockets[0]?.emitMessage(JSON.stringify({ type: "heartbeat" }));
  const overlaid = overlaySocketMarks(
    [{ symbol: "BTCUSD", mark_price: "1", timestamp: 1, contract_type: "perpetual_futures" }],
    now,
    feed,
  );
  assert.equal(overlaid[0]?.mark_price, "100");
  assert.equal(socketTickerFallback(now, feed)[0]?.symbol, "BTCUSD");
  sockets[0]?.close();
  assert.equal(feed.status().state, "down");
  const retry = queued.find((row) => row.ms === 1000);
  assert.ok(retry);
  retry?.fn();
  assert.equal(sockets.length, 2);
  sockets[1]?.emitOpen();
  assert.match(sockets[1]?.sent[1] ?? "", /BTCUSD/);
  assert.equal(sockets[1]?.sent.some((row) => row.includes("order")), false);
  now += HEARTBEAT_STALE_MS + 1;
  assert.equal(feed.status(now).state, "stale");
  assert.equal(socketTickerFallback(now, feed).length, 0);
  const watch = [...queued].reverse().find((row) => row.ms === HEARTBEAT_STALE_MS);
  watch?.fn();
  assert.equal(sockets[1]?.closed, true);
  assert.match(feed.status().lastError ?? "", /stale/);
  assert.equal(feed.status().usingRestFallback, true);
  feed.stop();
  const before = sockets.length;
  queued.forEach((row) => row.fn());
  assert.equal(sockets.length, before);
});

test("a late close from an old socket does not open another connection", async () => {
  const sockets: FakeSocket[] = [];
  const queued: { fn: () => void; ms: number; live: boolean }[] = [];
  const feed = new IndiaMarketFeed({
    symbols: ["BTCUSD"],
    socketFactory: () => {
      const socket = new FakeSocket();
      socket.close = () => {
        socket.closed = true;
        queueMicrotask(() => {
          for (const listener of socket.listeners.close) listener({});
        });
      };
      sockets.push(socket);
      return socket;
    },
    schedule: (fn, ms) => {
      const row = { fn, ms, live: true };
      queued.push(row);
      return () => {
        row.live = false;
      };
    },
  });
  feed.start();
  sockets[0]?.emitOpen();
  feed.stop();
  feed.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(queued.filter((row) => row.live && row.ms === 1000).length, 0);
  assert.equal(sockets.length, 2);
  assert.equal(sockets[1]?.closed, false);
  feed.stop();
});

test("named symbols replace an empty subscription and an unchanged list does not resubscribe", () => {
  const sockets: FakeSocket[] = [];
  const feed = new IndiaMarketFeed({
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    schedule: () => () => undefined,
  });
  feed.start();
  sockets[0]?.emitOpen();
  assert.deepEqual(sockets[0]?.sent, [JSON.stringify({ type: "enable_heartbeat" })]);
  feed.setSymbols(["ethusd", "BTCUSD", "BTCUSD"]);
  assert.match(sockets[0]?.sent.at(-1) ?? "", /"symbols":\["BTCUSD","ETHUSD"\]/);
  const count = sockets[0]?.sent.length ?? 0;
  feed.setSymbols(["ETHUSD", "BTCUSD"]);
  assert.equal(sockets[0]?.sent.length, count);
  feed.stop();
});

test("an open socket is live only after a fresh tick, and a stale tick is not live", () => {
  const sockets: FakeSocket[] = [];
  let now = 1_700_000_000_000;
  const feed = new IndiaMarketFeed({
    symbols: ["BTCUSD"],
    now: () => now,
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    schedule: () => () => undefined,
  });
  feed.start();
  sockets[0]?.emitOpen();
  assert.equal(feed.status().state, "connecting");
  assert.equal(feed.status().lastTickAt, null);
  sockets[0]?.emitMessage(
    JSON.stringify({
      type: "ticker",
      ts: now * 1000,
      d: [{ s: "BTCUSD", m: "100", q: ["100.1", "1", "99.9", "1"] }],
    }),
  );
  sockets[0]?.emitMessage(JSON.stringify({ type: "heartbeat" }));
  assert.equal(feed.status().state, "live");
  assert.equal(feed.status().lastTickAt, now);
  now += TICK_STALE_MS + 1;
  assert.equal(feed.status().state, "stale");
  assert.equal(feed.status().usingRestFallback, true);
  assert.equal(socketTickerFallback(now, feed).length, 0);
  assert.equal(
    overlaySocketMarks([{ symbol: "BTCUSD", mark_price: "1", timestamp: 1 }], now, feed)[0]?.mark_price,
    "1",
  );
  sockets[0]?.close();
  assert.equal(feed.status().state, "down");
  feed.stop();
});

test("the market socket override accepts a local ws url and rejects credentials and other schemes", () => {
  assert.equal(marketSocketUrl({}), "wss://public-socket.india.delta.exchange");
  assert.equal(marketSocketUrl({ SHORTLINE_MARKET_WS: "ws://127.0.0.1:9/feed" }), "ws://127.0.0.1:9/feed");
  assert.equal(marketSocketUrl({ SHORTLINE_MARKET_WS: "http://127.0.0.1:9/" }), "wss://public-socket.india.delta.exchange");
  assert.equal(
    marketSocketUrl({ SHORTLINE_MARKET_WS: "wss://user:secret@example.test/socket" }),
    "wss://public-socket.india.delta.exchange",
  );
  assert.equal(marketSocketUrl({ SHORTLINE_MARKET_WS: "not a url" }), "wss://public-socket.india.delta.exchange");
});
