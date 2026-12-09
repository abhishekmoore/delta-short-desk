import assert from "node:assert/strict";
import { test } from "node:test";
import { TICK_STALE_MS } from "./market/feed.ts";
import {
  MARKET_PUBLISH_HEARTBEAT_MS,
  MARKET_REPORT_STALE_MS,
  PUBLISHED_TICK_STALE_MS,
  createMarketPublisher,
  marketPublication,
  observePublishedMarket,
} from "./market/publish.ts";

test("published tick freshness matches the socket tick window", () => {
  assert.equal(PUBLISHED_TICK_STALE_MS, TICK_STALE_MS);
});

test("a live row is live only while the tick and the publication are fresh", () => {
  const now = Date.parse("2026-12-09T12:00:00.000Z");
  const tick = new Date(now - 1_000).toISOString();
  const reported = new Date(now).toISOString();
  const live = observePublishedMarket({ state: "live", tickAt: tick, error: null, reportedAt: reported }, now);
  assert.equal(live.state, "live");
  assert.equal(live.fresh, true);
  const oldTick = observePublishedMarket(
    { state: "live", tickAt: new Date(now - TICK_STALE_MS - 1).toISOString(), error: null, reportedAt: reported },
    now,
  );
  assert.equal(oldTick.state, "stale");
  assert.equal(oldTick.fresh, false);
  const silent = observePublishedMarket(
    { state: "live", tickAt: tick, error: null, reportedAt: new Date(now - MARKET_REPORT_STALE_MS - 1).toISOString() },
    now,
  );
  assert.equal(silent.state, "down");
  const missing = observePublishedMarket(null, now);
  assert.equal(missing.state, "down");
  const connecting = observePublishedMarket({ state: "connecting", tickAt: null, error: null, reportedAt: reported }, now);
  assert.equal(connecting.state, "connecting");
  assert.equal(connecting.fresh, false);
});

test("market errors are sanitized and a socket open is not published as live", () => {
  const row = marketPublication({
    state: "connecting",
    lastTickAt: null,
    lastError: "connect failed postgres://shortline:secret-pass@127.0.0.1/shortline",
  });
  assert.equal(row.state, "connecting");
  assert.equal(row.error, "Market socket failed. No order was sent.");
  assert.equal(JSON.stringify(row).includes("secret-pass"), false);
});

test("the publisher writes on change and heartbeat, and retries after a database failure", async () => {
  let now = 1_000_000;
  let state: "connecting" | "live" = "connecting";
  const writes: string[] = [];
  let fail = true;
  const publisher = createMarketPublisher({
    now: () => now,
    heartbeatMs: MARKET_PUBLISH_HEARTBEAT_MS,
    read: () => ({ state, lastTickAt: state === "live" ? now : null, lastError: null }),
    write: async (row) => {
      if (fail) {
        fail = false;
        throw new Error("connection terminated");
      }
      writes.push(row.state);
    },
  });
  await assert.rejects(() => publisher.tick(), /connection terminated/);
  assert.deepEqual(writes, []);
  state = "live";
  await publisher.tick();
  assert.deepEqual(writes, ["live"]);
  await publisher.tick();
  assert.deepEqual(writes, ["live"]);
  now += MARKET_PUBLISH_HEARTBEAT_MS;
  await publisher.tick();
  assert.deepEqual(writes, ["live", "live"]);
});
