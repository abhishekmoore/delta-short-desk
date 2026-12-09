import assert from "node:assert/strict";
import { test } from "node:test";
import { coldView } from "./view.ts";
import { resolveConfig } from "./types.ts";
import { assessTrial, TRIAL_EXPIRED_ALERT, TRIAL_MS, UNLOCK_VALUE } from "./live/gate.ts";
import type { TrialRow } from "./live/gate.ts";
import { maybeRunLive } from "./live/pass.ts";
import { DELTA_INDIA_INR_PER_USD } from "./live/fx.ts";
import { readMarginedBook, readOrderBook, stopCoversPosition } from "./live/reconcile.ts";
import { stableStopClientId } from "./live/orders.ts";
import { KILL_ATTEMPTS, KILL_BOOK_UNREADABLE, TRIAL_LOSS_BOOK_UNREADABLE, TRIAL_LOSS_CONFIRMED_FLAT, runLiveSession, type LiveCall, type LiveIntent } from "./live/session.ts";
import { beginLiveExecution, endLiveExecution, liveExecutionInFlight, withLiveLock } from "./live/lock.ts";
import { enforcedTradeLossCapInr, liveLeverage, liveRiskSnapshot, measureDailyLoss, sizeIsolatedShort } from "./live/size.ts";
import { testingRiskPolicy, testingSizingLimits } from "./live/testing-policy.ts";
import {
  closeAlreadyWorking,
  coverLimitPrice,
  entryAllowed,
  liveFollowUp,
  missingEpochBlocksLiveExchange,
  presentExecution,
  releaseToPaperDecision,
} from "./live/safety.ts";

const walletRow = {
  asset_symbol: "INR",
  available_balance: "100000",
  balance: "250000",
  user_id: 42,
};

const shortRow = {
  product_id: 27,
  product_symbol: "BTCUSD",
  size: -4,
  margin_mode: "isolated",
  entry_price: "100",
  mark_price: "101",
  contract_value: "1",
  realized_pnl: "0",
  unrealized_pnl: "0",
  realized_funding: "0",
};

function pendingStop(size: number, productIdOrPatch: number | Record<string, unknown> = 27) {
  const patch = typeof productIdOrPatch === "number" ? {} : productIdOrPatch;
  const productId = typeof productIdOrPatch === "number" ? productIdOrPatch : 27;
  return {
    id: 1,
    product_id: productId,
    client_order_id: stableStopClientId("current", productId, 1),
    stop_order_type: "stop_loss_order",
    stop_price: String(patch.stop_price ?? "11"),
    stop_trigger_method: "mark_price",
    order_type: "limit_order",
    limit_price: String(Number(patch.stop_price ?? "11") * 1.0005),
    reduce_only: "true",
    side: "buy",
    size,
    state: "pending",
    ...patch,
  };
}

function intent(patch: Partial<LiveIntent> = {}): LiveIntent {
  return {
    apiBase: "https://api.india.delta.exchange",
    now: 1_700_000_000_000,
    cycleBucket: 1,
    trialId: "current",
    entriesAllowed: true,
    kill: false,
    armedAt: 1_700_000_000_000,
    armedAvailableInr: 100_000,
    armedTotalInr: 250_000,
    heldSymbol: null,
    heldStopUsd: null,
    tickSize: 0.00000001,
    symbol: "BTCUSD",
    productId: 27,
    settlingAsset: "USD",
    quotingAsset: "USD",
    contractType: "perpetual_futures",
    notionalType: "vanilla",
    tradable: true,
    tradableReason: null,
    entryUsd: 10,
    stopUsd: 11,
    takeProfitUsd: 9,
    contractValue: 1,
    initialMargin: 0.5,
    exchangeLeverageCap: 2,
    configuredLeverageCap: 2,
    feeRate: 0.0005,
    fundingRate: 0.0001,
    slippageBps: 5,
    minQty: 1,
    maxQty: null,
    riskApproved: true,
    riskApprovedQty: 10_000,
    riskPolicy: testingRiskPolicy(500, 85),
    consecutiveLosingCloses: 0,
    shortGeneration: 1,
    ...patch,
  };
}

function scripted(handler: (call: LiveCall) => unknown) {
  const calls: LiveCall[] = [];
  return {
    calls,
    exchange: {
      async call(input: LiveCall) {
        calls.push(input);
        const custom = handler(input);
        if (custom !== undefined) return custom;
        if (input.path === "/v2/users/trading_preferences") return { success: true, result: { user_id: 42 } };
        if (input.path === "/v2/sub_accounts") {
          return { success: true, result: [{ id: 42, margin_mode: "isolated", is_sub_account: false }] };
        }
        if (input.path === "/v2/wallet/transactions") return { success: true, result: [], meta: { after: null, before: null } };
        if (input.path === "/v2/wallet/balances") return { success: true, result: [walletRow] };
        return { success: true, result: null };
      },
    },
  };
}

function ok(result: unknown) {
  return { success: true, result };
}

function tradingPage(amount: number) {
  return {
    success: true,
    result: [{ transaction_type: "settlement", amount: String(amount), asset_symbol: "INR" }],
    meta: { after: null, before: null },
  };
}

function tiedLedger(tradingInr: number, externalInr = 0) {
  return { complete: true as const, tradingInr, externalInr, signedSumInr: tradingInr + externalInr };
}

function trial(now: number, patch: Partial<TrialRow> = {}): TrialRow {
  return {
    id: "current",
    armedAt: now - 1_000,
    expiresAt: now + TRIAL_MS,
    killedAt: null,
    releasedAt: null,
    armedAvailableInr: 100_000,
    armedTotalInr: 250_000,
    ...patch,
  };
}

test("a missing lease epoch blocks a loaded live cycle and does not block a database outage", () => {
  assert.equal(missingEpochBlocksLiveExchange({ trialLoaded: true, runExchange: true, leaseEpoch: null }), true);
  assert.equal(missingEpochBlocksLiveExchange({ trialLoaded: true, runExchange: true, leaseEpoch: 4 }), false);
  assert.equal(missingEpochBlocksLiveExchange({ trialLoaded: false, runExchange: false, leaseEpoch: null }), false);
  assert.equal(missingEpochBlocksLiveExchange({ trialLoaded: true, runExchange: false, leaseEpoch: null }), false);
});

test("a confirmed flatten does not report the old short as still open", async () => {
  let reads = 0;
  const book = scripted((call) => {
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([]);
    if (call.path === "/v2/positions") {
      reads += 1;
      return ok(
        reads === 1
          ? { size: -4, product_id: 27, product_symbol: "BTCUSD", entry_price: "100", mark_price: "101" }
          : { size: 0, product_id: 27, product_symbol: "BTCUSD" },
      );
    }
    if (call.method === "POST") return ok({ id: 9 });
    return undefined;
  });
  const closed = await runLiveSession(
    book.exchange,
    intent({
      entriesAllowed: false,
      stopUsd: null,
      heldStopUsd: null,
      heldSymbol: null,
      symbol: "BTCUSD",
    }),
  );
  assert.equal(closed.status, "flattened");
  assert.equal(closed.positionSize, 0);
  assert.equal(closed.position, null);
  assert.equal(closed.positionConfirmed, true);
  assert.equal(book.calls.filter((call) => call.method === "POST" && call.body?.time_in_force === "ioc").length, 1);
});

test("cover limits step wider and never become a market order", () => {
  const first = coverLimitPrice({ attempt: 1, entryUsd: 100, stopUsd: 110, markUsd: null, slippageBps: 5 });
  assert.ok(first != null && first > 110);
  const second = coverLimitPrice({ attempt: 2, entryUsd: 100, stopUsd: 110, markUsd: null, slippageBps: 5 });
  const third = coverLimitPrice({ attempt: 3, entryUsd: 100, stopUsd: 110, markUsd: null, slippageBps: 5 });
  assert.ok(second != null && third != null && third > second && second > first);
  const marked = coverLimitPrice({ attempt: 1, entryUsd: 100, stopUsd: 110, markUsd: 200, slippageBps: 5 });
  assert.equal(marked, 200);
  assert.equal(coverLimitPrice({ attempt: 1, entryUsd: null, stopUsd: null, markUsd: null, slippageBps: 5 }), null);
});

test("entry is blocked when market data or the signal pipeline is down, and management still runs", () => {
  assert.equal(
    entryAllowed({
      gateEntries: true,
      blockNewEntries: false,
      marketOk: false,
      proposalReady: true,
      riskApproved: true,
    }),
    false,
  );
  assert.equal(
    liveFollowUp({ signalFailed: true, trialLoaded: true, manageExchange: true }).runExchange,
    true,
  );
  assert.equal(
    liveFollowUp({ signalFailed: true, trialLoaded: true, manageExchange: true }).blockNewEntries,
    true,
  );
  assert.deepEqual(liveFollowUp({ signalFailed: false, trialLoaded: false, manageExchange: true }), {
    runExchange: false,
    blockNewEntries: true,
  });
  assert.equal(
    entryAllowed({
      gateEntries: true,
      blockNewEntries: false,
      marketOk: true,
      proposalReady: true,
      riskApproved: true,
    }),
    true,
  );
});

test("a newer live-error hides a stale protected pass without deleting the record shape", () => {
  const view = presentExecution([
    {
      kind: "live-pass",
      at: "2026-12-07T10:00:00.000Z",
      payload: { status: "protected", positionSymbol: "BTCUSD", positionSize: -4, positionConfirmed: true, alert: null },
    },
    {
      kind: "live-error",
      at: "2026-12-07T10:01:00.000Z",
      payload: { message: "Socket hang up. No further order was sent by this cycle." },
    },
  ]);
  assert.equal(view.executionResult, "live-error");
  assert.equal(view.stopConfirmed, false);
  assert.equal(view.positionStatus, "unconfirmed");
  assert.equal(view.positionSize, null);
  assert.equal(view.manualIntervention, true);
  assert.match(view.lastError ?? "", /Socket hang up/);
  const older = presentExecution([
    {
      kind: "live-error",
      at: "2026-12-07T09:00:00.000Z",
      payload: { message: "old" },
    },
    {
      kind: "live-pass",
      at: "2026-12-07T10:02:00.000Z",
      payload: { status: "protected", positionSymbol: "BTCUSD", positionSize: -4, positionConfirmed: true },
    },
  ]);
  assert.equal(older.executionResult, "protected");
  assert.equal(older.stopConfirmed, true);
  assert.equal(older.positionStatus, "open");
  assert.equal(older.positionSize, -4);
});

test("return to paper is refused while any exchange size is open or unread", () => {
  const now = 5_000;
  const resting = { orderBook: "empty" as const, executionInFlight: false };
  const open = releaseToPaperDecision({ now, killedAt: now, expiresAt: now - 1, exchangeSizes: [-2], ...resting });
  assert.equal(open.ok, false);
  if (!open.ok) assert.match(open.error, /Management continues/);
  const unread = releaseToPaperDecision({ now, killedAt: now, expiresAt: now - 1, exchangeSizes: null, ...resting });
  assert.equal(unread.ok, false);
  const flat = releaseToPaperDecision({ now, killedAt: now, expiresAt: now - 1, exchangeSizes: [], ...resting });
  assert.equal(flat.ok, true);
  const early = releaseToPaperDecision({ now, killedAt: null, expiresAt: now + TRIAL_MS, exchangeSizes: [], ...resting });
  assert.equal(early.ok, false);
  const working = releaseToPaperDecision({ now, killedAt: now, expiresAt: now - 1, exchangeSizes: [], orderBook: "open", executionInFlight: false });
  assert.equal(working.ok, false);
  if (!working.ok) assert.match(working.error, /Resting orders/);
  const ordersUnknown = releaseToPaperDecision({ now, killedAt: now, expiresAt: now - 1, exchangeSizes: [], orderBook: "unknown", executionInFlight: false });
  assert.equal(ordersUnknown.ok, false);
  const busy = releaseToPaperDecision({ now, killedAt: now, expiresAt: now - 1, exchangeSizes: [], orderBook: "empty", executionInFlight: true });
  assert.equal(busy.ok, false);
  if (!busy.ok) assert.match(busy.error, /in flight/);
});

test("entry partially filled is stopped only for the fill, and a rejected stop then closes that size", async () => {
  let stopSize = 0;
  const book = scripted((call) => {
    if (call.path === "/v2/wallet/balances") return ok([walletRow]);
    if (call.path === "/v2/positions/margined") return ok([]);
    if (call.path.startsWith("/v2/orders/client_order_id/") && call.method === "GET" && !call.path.includes("flat")) {
      return ok(null);
    }
    if (call.path.endsWith("/orders/leverage") && call.method === "GET") return ok({ leverage: "2" });
    if (call.body?.side === "sell") {
      const size = Number(call.body.size);
      return ok({ id: 7, size, unfilled_size: size - 4 });
    }
    if (call.body?.stop_order_type === "stop_loss_order") {
      stopSize = Number(call.body.size);
      return { success: false, error: { code: "rejected" } };
    }
    if (call.path === "/v2/orders" && call.method === "GET") return ok([]);
    if (call.path === "/v2/positions") return ok({ size: stopSize && call.body ? -4 : -4 });
    if (call.body?.time_in_force === "ioc") return ok({ id: 9, size: call.body.size });
    return undefined;
  });
  const report = await runLiveSession(book.exchange, intent());
  assert.equal(stopSize, 4);
  const sell = report.ordersSent.find((call) => call.body?.side === "sell");
  assert.ok(sell && Number(sell.body?.size) > 4);
  const cover = report.ordersSent.find((call) => call.body?.reduce_only === "true" && call.body?.time_in_force === "ioc");
  assert.equal(cover?.body?.size, 4);
  assert.equal(cover?.body?.side, "buy");
  assert.equal(cover?.body?.order_type, "limit_order");
  assert.notEqual(cover?.body?.order_type, "market_order");
});

test("a stop timeout that the exchange accepted is not sent twice and is not flattened", async () => {
  let stops = 0;
  const book = scripted((call) => {
    if (call.path === "/v2/wallet/balances") return ok([walletRow]);
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.body?.stop_order_type === "stop_loss_order") {
      stops += 1;
      throw new Error("socket hang up");
    }
    if (call.path === "/v2/orders" && call.method === "GET") return ok(stops > 0 ? [pendingStop(4, { stop_price: "110" })] : []);
    return undefined;
  });
  const report = await runLiveSession(book.exchange, intent({ entriesAllowed: false, heldSymbol: "BTCUSD", heldStopUsd: 110 }));
  assert.equal(report.status, "stop-restored", report.error ?? report.alert ?? "no report details");
  assert.equal(stops, 1);
  assert.equal(book.calls.some((call) => call.body?.time_in_force === "ioc"), false);
});

test("a stop that is missing on the first read and present on the next is not closed", async () => {
  let orderReads = 0;
  const book = scripted((call) => {
    if (call.path === "/v2/wallet/balances") return ok([walletRow]);
    if (call.path === "/v2/positions/margined") return ok([]);
    if (call.path.startsWith("/v2/orders/client_order_id/") && call.method === "GET") return ok(null);
    if (call.path.endsWith("/orders/leverage") && call.method === "GET") return ok({ leverage: "2" });
    if (call.body?.side === "sell") return ok({ id: 7, size: call.body.size, unfilled_size: 0 });
    if (call.path === "/v2/positions" && call.method === "GET") {
      const qty = Number(book.calls.find((item) => item.body?.side === "sell")?.body?.size ?? 0);
      return ok({ size: qty > 0 ? -qty : 0, product_id: 27, product_symbol: "BTCUSD", entry_price: "10", mark_price: "10" });
    }
    if (call.body?.stop_order_type === "stop_loss_order") return ok({ id: 8 });
    if (call.path === "/v2/orders" && call.method === "GET") {
      orderReads += 1;
      return ok(orderReads >= 3 ? [pendingStop(Number(book.calls.find((item) => item.body?.side === "sell")?.body?.size ?? 1))] : []);
    }
    return undefined;
  });
  const report = await runLiveSession(book.exchange, intent({ takeProfitUsd: null }));
  assert.equal(report.status, "protected");
  assert.equal(book.calls.some((call) => call.body?.reduce_only === "true" && call.body?.time_in_force === "ioc"), false);
  assert.ok(orderReads >= 3);
});

test("emergency close uses the remaining size and stays critical when every reduce is rejected", async () => {
  let flats = 0;
  const partial = scripted((call) => {
    if (call.path === "/v2/wallet/balances") return ok([walletRow]);
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([pendingStop(4)]);
    if (call.path === "/v2/positions") return ok({ size: flats === 0 ? -4 : -2, product_id: 27, product_symbol: "BTCUSD", entry_price: "100", mark_price: "101" });
    if (call.body?.time_in_force === "ioc") {
      flats += 1;
      return ok({ id: flats });
    }
    return undefined;
  });
  const open = await runLiveSession(partial.exchange, intent({ kill: true }));
  assert.equal(open.status, "unprotected");
  assert.match(open.alert ?? "", /UNPROTECTED/);
  assert.match(open.alert ?? "", /CRITICAL/);
  assert.match(open.alert ?? "", /retry/);
  assert.equal(open.positionSize, -2);
  const sizes = partial.calls.filter((call) => call.body?.time_in_force === "ioc").map((call) => call.body?.size);
  assert.deepEqual(sizes, [4, 2, 2]);

  const rejected = scripted((call) => {
    if (call.path === "/v2/wallet/balances") return ok([walletRow]);
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([pendingStop(4)]);
    if (call.path === "/v2/positions") return ok({ size: -4, product_id: 27, product_symbol: "BTCUSD", entry_price: "100" });
    if (call.body?.time_in_force === "ioc") throw new Error("Delta rejected the request (post_only).");
    return undefined;
  });
  const stuck = await runLiveSession(rejected.exchange, intent({ kill: true }));
  assert.equal(stuck.status, "unprotected");
  assert.equal(stuck.positionSize, -4);
  assert.equal(rejected.calls.filter((call) => call.method === "POST" && call.path === "/v2/orders").length, KILL_ATTEMPTS);
  assert.equal(stuck.alert?.includes("not a liquidation"), true);
});

test("kill reports the remaining size and closes every open short, not the last audit symbol", async () => {
  const one = scripted((call) => {
    if (call.path === "/v2/wallet/balances") return ok([walletRow]);
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([pendingStop(4)]);
    if (call.path === "/v2/positions") return ok({ size: -4, product_id: 27, product_symbol: "BTCUSD", entry_price: "100" });
    if (call.body?.time_in_force === "ioc") return ok({ id: 1 });
    return undefined;
  });
  const remains = await runLiveSession(one.exchange, intent({ kill: true, symbol: null, heldSymbol: null }));
  assert.equal(remains.status, "unprotected");
  assert.equal(remains.positionSize, -4);
  assert.match(remains.alert ?? "", /BTCUSD -4/);

  const flatFor = new Set<number>();
  const many = scripted((call) => {
    if (call.path === "/v2/wallet/balances") return ok([walletRow]);
    if (call.path === "/v2/positions/margined") {
      return ok([
        shortRow,
        { ...shortRow, product_id: 28, product_symbol: "ETHUSD", size: -2 },
      ]);
    }
    if (call.path === "/v2/orders" && call.method === "GET") return ok([]);
    if (call.path === "/v2/positions") {
      const id = Number(call.query?.replace("product_id=", ""));
      return ok({
        size: flatFor.has(id) ? 0 : id === 28 ? -2 : -1,
        product_id: id,
        product_symbol: id === 28 ? "ETHUSD" : "BTCUSD",
        entry_price: "100",
      });
    }
    if (call.body?.time_in_force === "ioc") {
      flatFor.add(Number(call.body.product_id));
      return ok({ id: 1 });
    }
    return undefined;
  });
  const killed = await runLiveSession(many.exchange, intent({ kill: true, symbol: "BTCUSD" }));
  assert.equal(killed.status, "flattened");
  assert.equal(killed.positionSize, 0);
  const products = many.calls.filter((call) => call.body?.time_in_force === "ioc").map((call) => call.body?.product_id);
  assert.ok(products.includes(27));
  assert.ok(products.includes(28));
});

test("a resting reduce-only close blocks a duplicate kill order", async () => {
  const book = scripted((call) => {
    if (call.path === "/v2/wallet/balances") return ok([walletRow]);
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") {
      return ok([
        {
          id: 3,
          product_id: 27,
          client_order_id: "working",
          stop_order_type: null,
          reduce_only: "true",
          side: "buy",
          size: 4,
          state: "open",
        },
      ]);
    }
    if (call.path === "/v2/positions") return ok({ size: -4, product_id: 27, product_symbol: "BTCUSD", entry_price: "100" });
    return undefined;
  });
  const report = await runLiveSession(book.exchange, intent({ kill: true }));
  assert.equal(report.status, "unprotected");
  assert.equal(book.calls.some((call) => call.method === "POST"), false);
  assert.equal(closeAlreadyWorking([{ productId: 27, reduceOnly: true, side: "buy", state: "open", stopOrderType: null }], 27), true);
});

test("worker restart and an expired trial keep managing an open short and do not sell again", async () => {
  const restart = scripted((call) => {
    if (call.path === "/v2/wallet/balances") return ok([walletRow]);
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.body?.stop_order_type === "stop_loss_order") return ok({ id: 8 });
    if (call.path === "/v2/orders" && call.method === "GET") {
      const placed = restart.calls.some((item) => item.body?.stop_order_type === "stop_loss_order");
      return ok(placed ? [pendingStop(4, { stop_price: "110" })] : []);
    }
    return undefined;
  });
  const managed = await runLiveSession(
    restart.exchange,
    intent({ entriesAllowed: true, riskApproved: true, heldSymbol: "BTCUSD", heldStopUsd: 110, stopUsd: 110 }),
  );
  assert.equal(managed.status, "stop-restored");
  assert.equal(restart.calls.some((call) => call.body?.side === "sell"), false);

  const expired = assessTrial({
    unlock: UNLOCK_VALUE,
    now: 5_000 + TRIAL_MS,
    killed: false,
    trial: trial(5_000, { armedAt: 5_000, expiresAt: 5_000 + TRIAL_MS }),
  });
  assert.equal(expired.entriesAllowed, false);
  assert.equal(expired.manageExchange, true);
  const held = scripted((call) => {
    if (call.path === "/v2/wallet/balances") return ok([walletRow]);
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders") return ok([pendingStop(4)]);
    return undefined;
  });
  const kept = await runLiveSession(held.exchange, intent({ entriesAllowed: false, riskApproved: true }));
  assert.equal(kept.status, "protected");
  assert.equal(held.calls.some((call) => call.method === "POST"), false);
});

test("an entry timeout that left a position is protected and is not sold twice", async () => {
  let sells = 0;
  const book = scripted((call) => {
    if (call.path === "/v2/wallet/balances") return ok([walletRow]);
    if (call.path === "/v2/positions/margined") return ok([]);
    if (call.path.startsWith("/v2/orders/client_order_id/") && call.method === "GET") return ok(null);
    if (call.path.endsWith("/orders/leverage") && call.method === "GET") return ok({ leverage: "2" });
    if (call.body?.side === "sell") {
      sells += 1;
      throw new Error("socket hang up");
    }
    if (call.path === "/v2/positions") return ok({ size: -4, product_id: 27, product_symbol: "BTCUSD", entry_price: "10" });
    if (call.body?.stop_order_type === "stop_loss_order") return ok({ id: 8 });
    if (call.path === "/v2/orders" && call.method === "GET") {
      const placed = book.calls.some((item) => item.body?.stop_order_type === "stop_loss_order");
      return ok(placed ? [pendingStop(4)] : []);
    }
    if (call.method === "POST" && call.path.endsWith("/orders/leverage")) return ok({ leverage: "2" });
    return undefined;
  });
  const report = await runLiveSession(book.exchange, intent({ takeProfitUsd: null }));
  assert.equal(sells, 1);
  assert.equal(report.status, "protected");
  assert.equal(report.positionSize, -4);
  const stop = book.calls.find((call) => call.body?.stop_order_type === "stop_loss_order");
  assert.equal(stop?.body?.size, 4);
});

test("market data failure still reconciles an open position and does not enter", async () => {
  const previous = {
    key: process.env.DELTA_API_KEY,
    secret: process.env.DELTA_API_SECRET,
    unlock: process.env.DESK_LIVE_UNLOCK,
  };
  process.env.DELTA_API_KEY = "test-key";
  process.env.DELTA_API_SECRET = "test-secret";
  process.env.DESK_LIVE_UNLOCK = UNLOCK_VALUE;
  const calls: LiveCall[] = [];
  const saved: { payload: Record<string, unknown> | null } = { payload: null };
  try {
    const now = Date.now();
    await maybeRunLive(
      { view: coldView(resolveConfig({})), trial: trial(now), now },
      {
        fetchTickers: async () => {
          throw new Error("ticker down");
        },
        fetchProducts: async () => {
          throw new Error("products down");
        },
        loadLastAudit: async () => null,
        loadRecentCloseLosses: async () => ({ known: true, closes: [] }),
        auditLive: async (_kind, payload) => {
          saved.payload = payload as Record<string, unknown>;
        },
        createExchange: () => ({
          async call(input) {
            calls.push(input);
            if (input.path === "/v2/wallet/balances") return ok([walletRow]);
            if (input.path === "/v2/sub_accounts") {
              return ok([{ id: 42, margin_mode: "isolated", is_sub_account: false }]);
            }
            if (input.path === "/v2/positions/margined") return ok([shortRow]);
            if (input.path === "/v2/positions" && input.query === "product_id=27") return ok({ size: -4, entry_price: "100" });
            if (input.path === "/v2/tickers/BTCUSD") return ok({ symbol: "BTCUSD", mark_price: "101", timestamp: Math.floor(Date.now() / 1000) });
            if (input.path === "/v2/orders") return ok([pendingStop(4)]);
            return ok(null);
          },
        }),
      },
    );
  } finally {
    if (previous.key == null) delete process.env.DELTA_API_KEY;
    else process.env.DELTA_API_KEY = previous.key;
    if (previous.secret == null) delete process.env.DELTA_API_SECRET;
    else process.env.DELTA_API_SECRET = previous.secret;
    if (previous.unlock == null) delete process.env.DESK_LIVE_UNLOCK;
    else process.env.DESK_LIVE_UNLOCK = previous.unlock;
  }
  assert.equal(calls.some((call) => call.path === "/v2/positions/margined"), true);
  assert.equal(calls.some((call) => call.method === "POST"), false);
  assert.equal(saved.payload?.status, "unprotected");
  assert.match(String(saved.payload?.error ?? ""), /no stop/i);
  assert.equal(saved.payload?.marketDataOk, false);
  assert.equal(resolveConfig({ LIVE_TRADING_ENABLED: "true" }).liveTradingEnabled, false);
});

test("risk caps stay short-only, max 5x, 5% isolated, and contract value is not assumed to be 1", () => {
  assert.equal(DELTA_INDIA_INR_PER_USD, 85);
  assert.equal(liveLeverage({
    ceiling: 5, configuredCap: 100, exchangeCap: 100 }), null);
  assert.equal(liveLeverage({
    ceiling: 5, configuredCap: 5, exchangeCap: 100 }), 5);
  assert.equal(liveLeverage({
    ceiling: 5, configuredCap: 3, exchangeCap: 100 }), 3);
  assert.equal(liveLeverage({
    ceiling: 5, configuredCap: 3, exchangeCap: 2 }), 2);
  const unit = sizeIsolatedShort({
    limits: testingSizingLimits(85),
    availableInr: 100_000,
    armedAvailableInr: 100_000,
    remainingTrialInr: 10_000,
    leverage: 2,
    entryUsd: 100,
    stopUsd: 101,
    contractValue: 1,
    feeRate: 0.0005,
    fundingRate: 0.0001,
    minQty: 1,
    maxQty: null,
    riskApprovedQty: 10_000,
  });
  const fraction = sizeIsolatedShort({
    limits: testingSizingLimits(85),
    availableInr: 100_000,
    armedAvailableInr: 100_000,
    remainingTrialInr: 10_000,
    leverage: 2,
    entryUsd: 100,
    stopUsd: 101,
    contractValue: 0.001,
    feeRate: 0.0005,
    fundingRate: 0.0001,
    minQty: 1,
    maxQty: null,
    riskApprovedQty: 10_000,
  });
  assert.ok(!("error" in unit) && !("error" in fraction));
  if ("error" in unit || "error" in fraction) return;
  assert.equal(unit.leverage, 2);
  assert.equal(fraction.leverage, 2);
  assert.ok(fraction.qty > unit.qty);
  assert.ok(fraction.marginInr <= 100_000 * 0.05 + 1e-6);
  assert.equal(Math.round(fraction.notionalInr), Math.round(fraction.qty * 100 * 0.001 * 85));
});

test("the live INR planned-loss cap is independent of paper quantity and refuses a missing limit", () => {
  const snapshot = liveRiskSnapshot({
    policy: testingRiskPolicy(500, 85), availableInr: 100_000, totalInr: 250_000 });
  assert.ok(!("error" in snapshot));
  if ("error" in snapshot) return;
  assert.equal(snapshot.tradeLossCapInr, 1_200);
  assert.equal(snapshot.trialLossCapInr, 500);
  assert.equal(enforcedTradeLossCapInr(100_000, 0.012, 85), 1_200);
  assert.equal(enforcedTradeLossCapInr(100_000, Number.NaN, 85), null);
  const missingPolicy = liveRiskSnapshot({ availableInr: 100_000, totalInr: 250_000, policy: null });
  assert.equal("error" in missingPolicy && missingPolicy.error.includes("not configured"), true);
  assert.equal("error" in liveRiskSnapshot({
    policy: testingRiskPolicy(500, 85), availableInr: 100_000, totalInr: null }), true);
  assert.equal("error" in liveRiskSnapshot({
    policy: testingRiskPolicy(500, 85), availableInr: null, totalInr: 100_000 }), true);
  const huge = liveRiskSnapshot({
    policy: testingRiskPolicy(500, 85), availableInr: 5_000_000, totalInr: 5_000_000 });
  assert.ok(!("error" in huge));
  if ("error" in huge) return;
  assert.equal(huge.tradeLossCapInr, 60_000);
  assert.equal(huge.trialLossCapInr, 500);
  const underCap = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 5_000_000,
    armedTotalInr: 5_000_000,
    currentTotalInr: 4_999_501,
    openPnlInr: 0,
    ledger: tiedLedger(-499),
  });
  const atCap = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 5_000_000,
    armedTotalInr: 5_000_000,
    currentTotalInr: 4_999_500,
    openPnlInr: 0,
    ledger: tiedLedger(-500),
  });
  const overCap = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 100_000,
    armedTotalInr: 100_000,
    currentTotalInr: 99_499,
    openPnlInr: 0,
    ledger: tiedLedger(-501),
  });
  assert.equal(underCap.measured, true);
  assert.equal(atCap.measured, true);
  assert.equal(overCap.measured, true);
  if (!underCap.measured || !atCap.measured || !overCap.measured) return;
  assert.equal(underCap.lossInr, 499);
  assert.equal(underCap.limitInr, 500);
  assert.equal(underCap.breached, false);
  assert.equal(atCap.lossInr, 500);
  assert.equal(atCap.limitInr, 500);
  assert.equal(atCap.breached, true);
  assert.equal(overCap.lossInr, 501);
  assert.equal(overCap.limitInr, 500);
  assert.equal(overCap.breached, true);

  const floating499 = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 5_000_000,
    armedTotalInr: 5_000_000,
    currentTotalInr: 5_000_000,
    openPnlInr: -499,
    ledger: tiedLedger(0),
  });
  const floating500 = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 5_000_000,
    armedTotalInr: 5_000_000,
    currentTotalInr: 5_000_000,
    openPnlInr: -500,
    ledger: tiedLedger(0),
  });
  const combined501 = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 5_000_000,
    armedTotalInr: 5_000_000,
    currentTotalInr: 4_999_800,
    openPnlInr: -301,
    ledger: tiedLedger(-200),
  });
  assert.equal(floating499.measured && floating499.breached, false);
  assert.equal(floating500.measured && floating500.breached, true);
  assert.equal(combined501.measured && combined501.lossInr, 501);
  assert.equal(combined501.measured && combined501.breached, true);
  assert.equal(
    measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
      armedAvailableInr: 5_000_000,
      armedTotalInr: 5_000_000,
      currentTotalInr: 5_000_000,
      openPnlInr: null,
      ledger: tiedLedger(0),
    }).measured,
    false,
  );

  const tight = sizeIsolatedShort({
    limits: testingSizingLimits(85),
    availableInr: 100_000,
    armedAvailableInr: 10_000,
    remainingTrialInr: 10_000,
    leverage: 2,
    entryUsd: 10,
    stopUsd: 11,
    contractValue: 1,
    feeRate: 0.0005,
    fundingRate: 0.0001,
    minQty: 1,
    maxQty: null,
    riskApprovedQty: 10_000,
  });
  const loose = sizeIsolatedShort({
    limits: testingSizingLimits(85),
    availableInr: 100_000,
    armedAvailableInr: 100_000,
    remainingTrialInr: 500,
    leverage: 2,
    entryUsd: 10,
    stopUsd: 11,
    contractValue: 1,
    feeRate: 0.0005,
    fundingRate: 0.0001,
    minQty: 1,
    maxQty: null,
    riskApprovedQty: 10_000,
  });
  assert.ok(!("error" in tight) && !("error" in loose));
  if ("error" in tight || "error" in loose) return;
  assert.equal(tight.leverage, 2);
  assert.equal(tight.qty, 1);
  assert.equal(loose.qty, 5);
  assert.ok(loose.qty > tight.qty);
  assert.ok(tight.plannedLossInr <= 10_000 * 0.012 + 1e-6);
  assert.ok(loose.plannedLossInr <= 500 + 1e-6);

  const remainder = sizeIsolatedShort({
    limits: testingSizingLimits(85),
    availableInr: 100_000,
    armedAvailableInr: 100_000,
    remainingTrialInr: 1,
    leverage: 2,
    entryUsd: 10,
    stopUsd: 11,
    contractValue: 1,
    feeRate: 0.0005,
    fundingRate: 0.0001,
    minQty: 1,
    maxQty: null,
    riskApprovedQty: 10_000,
  });
  assert.equal("error" in remainder, true);
  if (!("error" in remainder)) return;
  assert.match(remainder.error, /remaining trial budget/);

  const oneTooMuch = sizeIsolatedShort({
    limits: testingSizingLimits(85),
    availableInr: 100_000,
    armedAvailableInr: 1_000,
    remainingTrialInr: 500,
    leverage: 2,
    entryUsd: 10,
    stopUsd: 11,
    contractValue: 1,
    feeRate: 0.0005,
    fundingRate: 0.0001,
    minQty: 1,
    maxQty: null,
    riskApprovedQty: 10_000,
  });
  assert.equal("error" in oneTooMuch, true);
  if (!("error" in oneTooMuch)) return;
  assert.match(oneTooMuch.error, /INR planned-loss cap/);

  const missing = sizeIsolatedShort({
    limits: testingSizingLimits(85),
    availableInr: 100_000,
    armedAvailableInr: 0,
    remainingTrialInr: 500,
    leverage: 2,
    entryUsd: 10,
    stopUsd: 11,
    contractValue: 1,
    feeRate: 0.0005,
    fundingRate: 0,
    minQty: 1,
    maxQty: null,
    riskApprovedQty: 10_000,
  });
  assert.equal("error" in missing, true);
  if (!("error" in missing)) return;
  assert.match(missing.error, /cannot be enforced/);
});

test("wallet or margin failure still reconciles an open short and does not call it flat", async () => {
  let closes = 0;
  const walletDown = scripted((call) => {
    if (call.path === "/v2/wallet/balances") throw new Error("wallet down");
    if (call.method === "POST" && call.body?.reduce_only === "true") closes += 1;
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/positions") return ok(closes > 0 ? { size: 0 } : { size: -4 });
    if (call.path === "/v2/orders" && call.method === "GET") return ok([pendingStop(4)]);
    return undefined;
  });
  const held = await runLiveSession(walletDown.exchange, intent({ entriesAllowed: false, kill: true }));
  assert.equal(held.status, "flattened");
  assert.equal(held.positionSize, 0);
  assert.equal(held.positionConfirmed, true);
  assert.equal(walletDown.calls.some((call) => call.path === "/v2/positions/margined"), true);
  assert.equal(closes > 0, true);
  assert.equal(walletDown.calls.some((call) => call.body?.side === "sell"), false);

  const protectedBook = scripted((call) => {
    if (call.path === "/v2/sub_accounts") throw new Error("margin down");
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([pendingStop(4)]);
    return undefined;
  });
  const kept = await runLiveSession(protectedBook.exchange, intent({ entriesAllowed: true, riskApproved: true }));
  assert.equal(kept.status, "protected");
  assert.equal(kept.positionSize, -4);
  assert.equal(kept.positionConfirmed, true);
  assert.equal(protectedBook.calls.some((call) => call.method === "POST"), false);

  const flat = scripted((call) => {
    if (call.path === "/v2/wallet/balances") throw new Error("wallet down");
    if (call.path === "/v2/positions/margined") return ok([]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([]);
    return undefined;
  });
  const blocked = await runLiveSession(flat.exchange, intent());
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.positionConfirmed, true);
  assert.equal(blocked.positionSize, 0);
  assert.equal(flat.calls.some((call) => call.method === "POST"), false);
});

test("an unreadable position book is not reported flat and sends no order", async () => {
  const thrown = scripted((call) => {
    if (call.path === "/v2/positions/margined") throw new Error("positions down");
    return undefined;
  });
  const failed = await runLiveSession(thrown.exchange, intent({ kill: true }));
  assert.equal(failed.positionConfirmed, false);
  assert.equal(failed.positionSize, null);
  assert.equal(failed.status === "flattened" || failed.status === "killed", false);
  assert.match(failed.alert ?? "", /not treated as flat/);
  assert.equal(thrown.calls.some((call) => call.method === "POST"), false);
  assert.equal(thrown.calls.some((call) => call.path === "/v2/wallet/balances"), false);

  const objectBook = scripted((call) => {
    if (call.path === "/v2/positions/margined") return ok({ positions: [] });
    return undefined;
  });
  const unknown = await runLiveSession(objectBook.exchange, intent({ kill: true }));
  assert.equal(unknown.positionConfirmed, false);
  assert.equal(unknown.positionSize, null);
  assert.equal(objectBook.calls.some((call) => call.method === "POST"), false);
  assert.equal(objectBook.calls.some((call) => call.path === "/v2/wallet/balances"), false);
});

test("return to paper treats only an explicit position list as flat", () => {
  const empty = readMarginedBook({ success: true, result: [] });
  assert.equal(empty.ok, true);
  if (empty.ok) {
    assert.deepEqual(empty.sizes, []);
    assert.equal(releaseToPaperDecision({ now: 5_000, killedAt: 5_000, expiresAt: 4_000, exchangeSizes: empty.sizes, orderBook: "empty", executionInFlight: false }).ok, true);
  }
  assert.equal(readMarginedBook([]).ok, true);

  const objectResult = readMarginedBook({ success: true, result: { positions: [] } });
  assert.equal(objectResult.ok, false);
  const missing = readMarginedBook({ success: true });
  assert.equal(missing.ok, false);
  const rejected = readMarginedBook({ success: false, result: [] });
  assert.equal(rejected.ok, false);
  const malformed = readMarginedBook({ success: true, result: [{ size: "nope" }] });
  assert.equal(malformed.ok, false);
  const mixed = readMarginedBook({
    success: true,
    result: [shortRow, { product_id: 28, product_symbol: "ETHUSD" }],
  });
  assert.equal(mixed.ok, false);
  for (const unread of [objectResult, missing, rejected, malformed, mixed]) {
    assert.equal(unread.ok, false);
    const decision = releaseToPaperDecision({ now: 5_000, killedAt: 5_000, expiresAt: 4_000, exchangeSizes: null, orderBook: "unknown", executionInFlight: false });
    assert.equal(decision.ok, false);
    if (!decision.ok) assert.match(decision.error, /not applied/);
  }
  const open = readMarginedBook({ success: true, result: [shortRow] });
  assert.equal(open.ok, true);
  if (open.ok) {
    assert.deepEqual(open.sizes, [-4]);
    const decision = releaseToPaperDecision({ now: 5_000, killedAt: 5_000, expiresAt: 4_000, exchangeSizes: open.sizes, orderBook: "empty", executionInFlight: false });
    assert.equal(decision.ok, false);
  }
});

const brokenOrder = { id: 1, product_id: 27 };

test("an order book is accepted only when every row is identifiable", () => {
  const empty = readOrderBook([]);
  assert.equal(empty.ok, true);
  if (empty.ok) assert.deepEqual(empty.orders, []);
  const wrappedEmpty = readOrderBook({ success: true, result: [] });
  assert.equal(wrappedEmpty.ok, true);
  if (wrappedEmpty.ok) assert.equal(wrappedEmpty.truncated, false);

  const valid = readOrderBook({ success: true, result: [pendingStop(4)] });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.orders.length, 1);
    assert.equal(valid.orders[0]?.reduceOnly, true);
    assert.equal(valid.orders[0]?.side, "buy");
    assert.equal(valid.orders[0]?.stopOrderType, "stop_loss_order");
    assert.equal(valid.orders[0]?.state, "pending");
    assert.equal(valid.orders[0]?.size, 4);
    assert.equal(valid.orders[0]?.productId, 27);
  }

  assert.equal(readOrderBook([brokenOrder]).ok, false);
  assert.equal(readOrderBook([pendingStop(4), brokenOrder]).ok, false);
  assert.equal(readOrderBook({ success: false, result: [] }).ok, false);
  assert.equal(readOrderBook({ success: true }).ok, false);
  assert.equal(readOrderBook({ success: true, result: { orders: [] } }).ok, false);
});

test("an unknown order book does not stop, close, or enter, and a valid stop still protects", async () => {
  const naked = scripted((call) => {
    if (call.path === "/v2/wallet/balances") throw new Error("wallet down");
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([brokenOrder]);
    return undefined;
  });
  const uncovered = await runLiveSession(naked.exchange, intent({ entriesAllowed: false, heldSymbol: "BTCUSD", heldStopUsd: 110 }));
  assert.equal(uncovered.status, "unprotected");
  assert.equal(uncovered.positionSize, -4);
  assert.match(uncovered.alert ?? "", /UNPROTECTED/);
  assert.match(uncovered.alert ?? "", /CRITICAL/);
  assert.match(uncovered.alert ?? "", /[Hh]uman intervention/);
  assert.equal(naked.calls.some((call) => call.method === "POST"), false);

  let orderReads = 0;
  const kill = scripted((call) => {
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") {
      orderReads += 1;
      return ok(orderReads === 1 ? [] : [brokenOrder]);
    }
    if (call.path === "/v2/positions") return ok({ size: -4, product_id: 27, product_symbol: "BTCUSD", entry_price: "100" });
    return undefined;
  });
  const held = await runLiveSession(kill.exchange, intent({ kill: true }));
  assert.equal(held.status, "unprotected");
  assert.match(held.alert ?? "", /CRITICAL/);
  assert.match(held.alert ?? "", /[Hh]uman intervention/);
  assert.equal(kill.calls.some((call) => call.method === "POST"), false);

  const entry = scripted((call) => {
    if (call.path === "/v2/positions/margined") return ok([]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([pendingStop(4), brokenOrder]);
    return undefined;
  });
  const blocked = await runLiveSession(entry.exchange, intent());
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.positionConfirmed, true);
  assert.equal(blocked.positionSize, 0);
  assert.match(blocked.alert ?? "", /CRITICAL/);
  assert.match(blocked.alert ?? "", /[Hh]uman intervention/);
  assert.equal(entry.calls.some((call) => call.method === "POST"), false);

  let stops = 0;
  let reads = 0;
  const once = scripted((call) => {
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.body?.stop_order_type === "stop_loss_order") {
      stops += 1;
      return ok({ id: 8 });
    }
    if (call.path === "/v2/orders" && call.method === "GET") {
      reads += 1;
      return ok(reads === 1 ? [] : [brokenOrder]);
    }
    if (call.path.startsWith("/v2/orders/client_order_id/") && call.method === "GET") return ok(null);
    return undefined;
  });
  const ambiguous = await runLiveSession(once.exchange, intent({ entriesAllowed: false, heldSymbol: "BTCUSD", heldStopUsd: 110 }));
  assert.equal(stops, 1);
  assert.equal(ambiguous.status, "unprotected");
  assert.match(ambiguous.alert ?? "", /[Hh]uman intervention/);
  assert.equal(once.calls.some((call) => call.body?.time_in_force === "ioc"), false);

  const covered = scripted((call) => {
    if (call.path === "/v2/sub_accounts") throw new Error("margin down");
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([pendingStop(4)]);
    return undefined;
  });
  const kept = await runLiveSession(covered.exchange, intent({ entriesAllowed: true, riskApproved: true }));
  assert.equal(kept.status, "protected");
  assert.equal(kept.positionSize, -4);
  assert.equal(kept.stopUsd != null, true);
  assert.equal(covered.calls.some((call) => call.method === "POST"), false);
});

test("an unknown first order read stays unknown when the second read is an empty list", async () => {
  let stops = 0;
  let orderReads = 0;
  const book = scripted((call) => {
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.body?.stop_order_type === "stop_loss_order") {
      stops += 1;
      return ok({ id: 8 });
    }
    if (call.path.startsWith("/v2/orders/client_order_id/") && call.method === "GET") return ok(null);
    if (call.path === "/v2/orders" && call.method === "GET") {
      orderReads += 1;
      if (orderReads === 1) return ok([]);
      if (orderReads === 2) return ok([brokenOrder]);
      return ok([]);
    }
    return undefined;
  });
  const report = await runLiveSession(book.exchange, intent({ entriesAllowed: false, heldSymbol: "BTCUSD", heldStopUsd: 110 }));
  assert.equal(orderReads, 3);
  assert.equal(stops, 1);
  assert.equal(report.status, "unprotected");
  assert.equal(report.positionSize, -4);
  assert.match(report.alert ?? "", /unknown/);
  assert.match(report.alert ?? "", /[Hh]uman intervention/);
  assert.equal(book.calls.some((call) => call.body?.time_in_force === "ioc"), false);
  assert.equal(book.calls.filter((call) => call.body?.stop_order_type === "stop_loss_order").length, 1);
});

test("kill and entry cannot overlap, and a latched kill does not send an entry", async () => {
  let releaseFirst: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let secondStarted = false;
  const first = withLiveLock(async () => {
    beginLiveExecution();
    await gate;
    endLiveExecution();
  });
  await Promise.resolve();
  assert.equal(liveExecutionInFlight(), true);
  const second = withLiveLock(async () => {
    secondStarted = true;
    assert.equal(liveExecutionInFlight(), false);
  });
  await Promise.resolve();
  assert.equal(secondStarted, false);
  releaseFirst?.();
  await Promise.all([first, second]);
  assert.equal(secondStarted, true);

  const flat = scripted((call) => {
    if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return ok([]);
    if (call.path === "/v2/positions") return ok({ size: 0 });
    if (call.path.endsWith("/orders/leverage") && call.method === "GET") return ok({ leverage: "2" });
    if (call.body?.side === "sell") throw new Error("entry posted after kill");
    return undefined;
  });
  const heldOff = await runLiveSession(flat.exchange, intent({ killLatched: async () => true }));
  assert.equal(heldOff.status, "killed");
  assert.equal(heldOff.positionSize, 0);
  assert.equal(flat.calls.some((call) => call.body?.side === "sell"), false);

  const filled = scripted((call) => {
    if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return ok([]);
    if (call.path === "/v2/positions") return ok({ size: -4, product_id: 27, product_symbol: "BTCUSD", entry_price: "10" });
    if (call.path.endsWith("/orders/leverage") && call.method === "GET") return ok({ leverage: "2" });
    if (call.body?.side === "sell") throw new Error("entry posted after kill");
    if (call.body?.time_in_force === "ioc") return ok({ id: 9 });
    return undefined;
  });
  const reconciled = await runLiveSession(filled.exchange, intent({ killLatched: async () => true }));
  assert.notEqual(reconciled.status, "protected");
  assert.notEqual(reconciled.status, "flattened");
  assert.equal(reconciled.positionSize, -4);
  assert.equal(filled.calls.some((call) => call.body?.side === "sell"), false);
  assert.equal(filled.calls.some((call) => call.body?.time_in_force === "ioc"), true);
});

test("a missing unfilled size is not a full fill, and the stop uses the position read", async () => {
  let stopSize = 0;
  const missing = scripted((call) => {
    if (call.path === "/v2/positions/margined" || (call.path === "/v2/orders" && call.method === "GET")) return ok([]);
    if (call.path.startsWith("/v2/orders/client_order_id/")) return ok(null);
    if (call.path.endsWith("/orders/leverage") && call.method === "GET") return ok({ leverage: "2" });
    if (call.body?.side === "sell") return ok({ id: 7, size: call.body.size });
    if (call.path === "/v2/positions") return ok(null);
    return undefined;
  });
  const unknown = await runLiveSession(missing.exchange, intent({ takeProfitUsd: null }));
  assert.equal(unknown.status, "unprotected");
  assert.equal(unknown.positionConfirmed, false);
  assert.match(unknown.alert ?? "", /[Mm]anual intervention|CRITICAL/);
  assert.equal(missing.calls.some((call) => call.body?.stop_order_type === "stop_loss_order"), false);

  const partial = scripted((call) => {
    if (call.path === "/v2/positions/margined") return ok([]);
    if (call.path.startsWith("/v2/orders/client_order_id/")) return ok(null);
    if (call.path.endsWith("/orders/leverage") && call.method === "GET") return ok({ leverage: "2" });
    if (call.body?.side === "sell") return ok({ id: 7, size: 100, unfilled_size: 96 });
    if (call.path === "/v2/positions") return ok({ size: -4, product_id: 27, product_symbol: "BTCUSD", entry_price: "10" });
    if (call.body?.stop_order_type === "stop_loss_order") {
      stopSize = Number(call.body.size);
      return ok({ id: 8 });
    }
    if (call.path === "/v2/orders" && call.method === "GET") return ok(stopSize ? [pendingStop(stopSize)] : []);
    return undefined;
  });
  const opened = await runLiveSession(partial.exchange, intent({ takeProfitUsd: null }));
  assert.equal(opened.status, "protected");
  assert.equal(opened.positionSize, -4);
  assert.equal(stopSize, 4);
});

test("an unreadable order book leaves kill latched and the next readable cycle retries", async () => {
  const blocked = scripted((call) => {
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([brokenOrder]);
    return undefined;
  });
  const first = await runLiveSession(blocked.exchange, intent({ kill: true }));
  assert.equal(first.status, "kill-latched");
  assert.equal(first.alert, KILL_BOOK_UNREADABLE);
  assert.equal(first.error, KILL_BOOK_UNREADABLE);
  assert.notEqual(first.status, "flattened");
  assert.notEqual(first.status, "protected");
  assert.equal(blocked.calls.some((call) => call.method === "POST"), false);

  const truncated = scripted((call) => {
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok(Array.from({ length: 100 }, () => pendingStop(4)));
    return undefined;
  });
  const page = await runLiveSession(truncated.exchange, intent({ kill: true }));
  assert.equal(page.alert, KILL_BOOK_UNREADABLE);
  assert.equal(truncated.calls.some((call) => call.method === "POST"), false);

  const retry = scripted((call) => {
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([]);
    if (call.path === "/v2/positions") return ok({ size: -4, product_id: 27, product_symbol: "BTCUSD", entry_price: "100", mark_price: "101" });
    if (call.body?.time_in_force === "ioc") return ok({ id: 3 });
    return undefined;
  });
  const again = await runLiveSession(retry.exchange, intent({ kill: true }));
  assert.equal(again.status, "unprotected");
  assert.equal(retry.calls.some((call) => call.body?.time_in_force === "ioc"), true);
  assert.notEqual(again.status, "flattened");
});

test("a stale protected pass is unconfirmed and a fresh one is not", () => {
  const now = Date.parse("2026-12-07T12:00:00.000Z");
  const fresh = presentExecution(
    [
      {
        kind: "live-pass",
        at: new Date(now - 30_000).toISOString(),
        payload: { status: "protected", positionSymbol: "BTCUSD", positionSize: -4, positionConfirmed: true },
      },
    ],
    { now, staleAfterMs: 150_000, heartbeatAt: new Date(now - 10_000).toISOString() },
  );
  assert.equal(fresh.positionStatus, "open");
  assert.equal(fresh.stopConfirmed, true);
  assert.equal(fresh.manualIntervention, false);

  const old = presentExecution(
    [
      {
        kind: "live-pass",
        at: new Date(now - 10 * 60_000).toISOString(),
        payload: { status: "protected", positionSymbol: "BTCUSD", positionSize: -4, positionConfirmed: true },
      },
    ],
    { now, staleAfterMs: 150_000, heartbeatAt: new Date(now).toISOString() },
  );
  assert.equal(old.positionStatus, "unconfirmed");
  assert.equal(old.stopConfirmed, false);
  assert.equal(old.executionResult, "stale");
  assert.equal(old.positionSize, null);
  assert.equal(old.manualIntervention, true);
  assert.match(old.alert ?? "", /UNCONFIRMED/);

  const beat = presentExecution(
    [
      {
        kind: "live-pass",
        at: new Date(now - 5_000).toISOString(),
        payload: { status: "protected", positionSymbol: "BTCUSD", positionSize: -4, positionConfirmed: true },
      },
    ],
    { now, staleAfterMs: 150_000, heartbeatAt: null },
  );
  assert.equal(beat.positionStatus, "unconfirmed");
  assert.equal(beat.stopConfirmed, false);
  assert.equal(beat.manualIntervention, true);
});

function freshEntryBook(extra?: (call: LiveCall) => unknown) {
  const book = scripted((call) => {
    if (extra) {
      const custom = extra(call);
      if (custom !== undefined) return custom;
    }
    if (call.path === "/v2/positions/margined") return ok([]);
    if (call.path.endsWith("/orders/leverage") && call.method === "GET") return ok({ leverage: "2" });
    if (call.path === "/v2/positions") {
      return ok({ size: -4, product_id: 27, product_symbol: "BTCUSD", entry_price: "10", mark_price: "10" });
    }
    if (call.body?.side === "sell") return ok({ id: 7, size: Number(call.body.size), unfilled_size: 0 });
    if (call.body?.stop_order_type === "stop_loss_order") return ok({ id: 8 });
    if (call.path.startsWith("/v2/orders/client_order_id/") && call.method === "GET") return ok(null);
    if (call.path === "/v2/orders" && call.method === "GET") {
      const placed = book.calls.some((item) => item.body?.stop_order_type === "stop_loss_order");
      return ok(placed ? [pendingStop(4)] : []);
    }
    if (call.body?.stop_order_type === "take_profit_order") return ok({ id: 9, state: "open" });
    return undefined;
  });
  return book;
}

function targetPosts(calls: LiveCall[]) {
  return calls.filter((call) => call.method === "POST" && call.body?.stop_order_type === "take_profit_order");
}

test("a take-profit is reduce-only and a later cycle does not send another", async () => {
  const first = freshEntryBook();
  const opened = await runLiveSession(
    first.exchange,
    intent({ killLatched: async () => false, holdLease: async () => true }),
  );
  assert.equal(opened.status, "protected");
  assert.equal(opened.positionSize, -4);
  const targets = targetPosts(first.calls);
  assert.equal(targets.length, 1);
  assert.equal(targets[0]?.body?.reduce_only, "true");
  assert.equal(targets[0]?.body?.side, "buy");
  assert.equal(targets[0]?.body?.size, 4);
  assert.notEqual(targets[0]?.body?.order_type, "market_order");

  const again = scripted((call) => {
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([pendingStop(4)]);
    return undefined;
  });
  const second = await runLiveSession(
    again.exchange,
    intent({ killLatched: async () => false, holdLease: async () => true }),
  );
  assert.equal(second.status, "protected");
  assert.equal(second.positionSize, -4);
  assert.equal(again.calls.some((call) => call.method === "POST"), false);
});

test("a lost lease blocks the take-profit and leaves the protected short in place", async () => {
  const refused = freshEntryBook();
  const held = await runLiveSession(refused.exchange, intent({ killLatched: async () => false, holdLease: async () => false }));
  assert.equal(held.status, "protected");
  assert.equal(held.positionSize, -4);
  assert.equal(held.position?.size, -4);
  assert.equal(targetPosts(refused.calls).length, 0);
  assert.equal(refused.calls.some((call) => call.body?.stop_order_type === "stop_loss_order"), true);

  const thrown = freshEntryBook();
  const still = await runLiveSession(
    thrown.exchange,
    intent({
      killLatched: async () => false,
      holdLease: async () => {
        throw new Error("lease renew failed");
      },
    }),
  );
  assert.equal(still.status, "protected");
  assert.equal(still.positionSize, -4);
  assert.equal(targetPosts(thrown.calls).length, 0);
});

test("a kill that latches after the stop blocks the take-profit", async () => {
  let reads = 0;
  const book = freshEntryBook();
  const report = await runLiveSession(
    book.exchange,
    intent({
      holdLease: async () => true,
      killLatched: async () => {
        reads += 1;
        return reads > 1;
      },
    }),
  );
  assert.equal(reads, 2);
  assert.equal(report.status, "protected");
  assert.equal(report.positionSize, -4);
  assert.notEqual(report.status, "flattened");
  assert.equal(targetPosts(book.calls).length, 0);
  assert.equal(book.calls.some((call) => call.body?.stop_order_type === "stop_loss_order"), true);
});

test("a failed or fill-shaped take-profit is not treated as an exit", async () => {
  const rejected = freshEntryBook((call) => {
    if (call.body?.stop_order_type === "take_profit_order") throw new Error("target rejected");
    return undefined;
  });
  const open = await runLiveSession(
    rejected.exchange,
    intent({ killLatched: async () => false, holdLease: async () => true }),
  );
  assert.equal(open.status, "protected");
  assert.equal(open.positionSize, -4);
  assert.equal(open.position?.size, -4);
  assert.notEqual(open.status, "flattened");
  assert.equal(targetPosts(rejected.calls).length, 1);
  assert.equal(targetPosts(rejected.calls)[0]?.body?.reduce_only, "true");

  const filledBody = freshEntryBook((call) => {
    if (call.body?.stop_order_type === "take_profit_order") {
      return ok({ id: 9, size: 4, unfilled_size: 0, state: "filled" });
    }
    return undefined;
  });
  const stillShort = await runLiveSession(
    filledBody.exchange,
    intent({ killLatched: async () => false, holdLease: async () => true }),
  );
  assert.equal(stillShort.status, "protected");
  assert.equal(stillShort.positionSize, -4);
  assert.equal(stillShort.positionConfirmed, true);
  assert.notEqual(stillShort.positionSize, 0);

  const duplicateId = freshEntryBook((call) => {
    if (call.path.startsWith("/v2/orders/client_order_id/") && call.method === "GET" && call.path.includes("slt")) {
      return ok({ id: 44 });
    }
    return undefined;
  });
  const skipped = await runLiveSession(
    duplicateId.exchange,
    intent({ killLatched: async () => false, holdLease: async () => true }),
  );
  assert.equal(skipped.status, "protected");
  assert.equal(skipped.positionSize, -4);
  assert.equal(targetPosts(duplicateId.calls).length, 0);

  assert.equal(
    stopCoversPosition(
      {
        id: 9,
        clientOrderId: "target",
        productId: 27,
        stopOrderType: "take_profit_order",
        stopPrice: 9,
        stopTriggerMethod: "mark_price",
        orderType: "limit_order",
        limitPrice: 9.0045,
        reduceOnly: true,
        side: "buy",
        size: 4,
        state: "open",
      },
      { productId: 27, size: -4 },
      { clientOrderId: "target", stopPrice: 11, limitPrice: 11.0055 },
    ),
    false,
  );
});

test("stop coverage requires the exact live reduce-only stop-limit order and full size", () => {
  const position = { productId: 27, size: -4 };
  const expected = { clientOrderId: stableStopClientId("current", 27, 1), stopPrice: 11, limitPrice: 11.0055 };
  const base = {
    id: 1,
    clientOrderId: expected.clientOrderId,
    productId: 27,
    stopOrderType: "stop_loss_order",
    stopPrice: 11,
    stopTriggerMethod: "mark_price",
    orderType: "limit_order",
    limitPrice: 11.0055,
    reduceOnly: true,
    side: "buy",
    size: 4,
    state: "pending",
  };
  assert.equal(stopCoversPosition(base, position, expected), true);
  assert.equal(stopCoversPosition({ ...base, orderType: "market_order" }, position, expected), false);
  assert.equal(stopCoversPosition({ ...base, limitPrice: 11.01 }, position, expected), false);
  assert.equal(stopCoversPosition({ ...base, size: 3 }, position, expected), false);
  assert.equal(stopCoversPosition({ ...base, reduceOnly: false }, position, expected), false);
  assert.equal(stopCoversPosition({ ...base, state: "cancelled" }, position, expected), false);
});

test("a trial loss at the armed INR limit flattens only after the position read is flat", async () => {
  const down = { ...walletRow, balance: "96000", available_balance: "96000" };
  let reads = 0;
  const book = scripted((call) => {
    if (call.path === "/v2/wallet/transactions") return tradingPage(-4_000);
    if (call.path === "/v2/wallet/balances") return ok([down]);
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([pendingStop(4)]);
    if (call.path === "/v2/positions") {
      reads += 1;
      return ok(
        reads === 1
          ? { size: -4, product_id: 27, product_symbol: "BTCUSD", entry_price: "100", mark_price: "101" }
          : { size: 0, product_id: 27, product_symbol: "BTCUSD" },
      );
    }
    if (call.method === "POST") return ok({ id: 9, size: 4, unfilled_size: 0, state: "filled" });
    return undefined;
  });
  const closed = await runLiveSession(
    book.exchange,
    intent({ kill: false, entriesAllowed: true, armedAvailableInr: 100_000, armedTotalInr: 100_000 }),
  );
  assert.equal(closed.status, "flattened");
  assert.equal(closed.position, null);
  assert.equal(closed.positionSize, 0);
  assert.equal(closed.positionConfirmed, true);
  assert.equal(closed.error, TRIAL_LOSS_CONFIRMED_FLAT);
  const close = book.calls.find((call) => call.method === "POST" && call.body?.time_in_force === "ioc");
  assert.equal(close?.body?.reduce_only, "true");
  assert.equal(close?.body?.side, "buy");
  assert.notEqual(close?.body?.order_type, "market_order");
  assert.equal(book.calls.some((call) => call.body?.side === "sell"), false);

  const stuck = scripted((call) => {
    if (call.path === "/v2/wallet/transactions") return tradingPage(-4_000);
    if (call.path === "/v2/wallet/balances") return ok([down]);
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([pendingStop(4)]);
    if (call.path === "/v2/positions") {
      return ok({ size: -4, product_id: 27, product_symbol: "BTCUSD", entry_price: "100", mark_price: "101" });
    }
    if (call.method === "POST") return ok({ id: 9, size: 4, unfilled_size: 0, state: "filled" });
    return undefined;
  });
  const open = await runLiveSession(stuck.exchange, intent({ armedTotalInr: 100_000, kill: false }));
  assert.equal(open.status, "unprotected");
  assert.notEqual(open.status, "flattened");
  assert.equal(open.positionSize, -4);
  assert.match(open.alert ?? "", /UNPROTECTED/);
  assert.equal(stuck.calls.filter((call) => call.method === "POST" && call.body?.time_in_force === "ioc").length, KILL_ATTEMPTS);

  const blind = scripted((call) => {
    if (call.path === "/v2/wallet/transactions") return tradingPage(-4_000);
    if (call.path === "/v2/wallet/balances") return ok([down]);
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([brokenOrder]);
    return undefined;
  });
  const held = await runLiveSession(blind.exchange, intent({ armedTotalInr: 100_000, kill: false }));
  assert.equal(held.status, "unprotected");
  assert.equal(held.error, TRIAL_LOSS_BOOK_UNREADABLE);
  assert.equal(held.positionSize, -4);
  assert.equal(blind.calls.some((call) => call.method === "POST"), false);
});

test("a configured 500 INR daily loss ignores wallet size at 499, 500, and 501", async () => {
  const walletAt = (balance: string) => ({ ...walletRow, balance, available_balance: "100000" });
  const armed = { armedAvailableInr: 100_000, armedTotalInr: 100_000, kill: false };

  const held = scripted((call) => {
    if (call.path === "/v2/wallet/transactions") return tradingPage(-499);
    if (call.path === "/v2/wallet/balances") return ok([walletAt("99501")]);
    // Isolate the realised-wallet 499 INR boundary: no floating loss in this fixture.
    if (call.path === "/v2/positions/margined") return ok([{ ...shortRow, mark_price: "100" }]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([pendingStop(4)]);
    return undefined;
  });
  const kept = await runLiveSession(held.exchange, intent({ ...armed, entriesAllowed: true }));
  assert.equal(kept.status, "protected");
  assert.equal(kept.positionSize, -4);
  assert.equal(kept.walletLossInr, 499);
  assert.equal(kept.alert, null);
  assert.equal(held.calls.some((call) => call.method === "POST"), false);

  const flat499 = scripted((call) => {
    if (call.path === "/v2/wallet/transactions") return tradingPage(-499);
    if (call.path === "/v2/wallet/balances") return ok([walletAt("99501")]);
    if (call.path === "/v2/positions/margined") return ok([]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([]);
    return undefined;
  });
  const blocked = await runLiveSession(flat499.exchange, intent(armed));
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.error ?? "", /One contract would exceed the remaining trial budget/);
  assert.equal(flat499.calls.some((call) => call.method === "POST"), false);
  assert.equal(flat499.calls.some((call) => call.body?.side === "sell"), false);

  const flatAt = async (balance: string) => {
    const book = scripted((call) => {
      if (call.path === "/v2/wallet/transactions") return tradingPage(Number(balance) - 100_000);
      if (call.path === "/v2/wallet/balances") return ok([walletAt(balance)]);
      if (call.path === "/v2/positions/margined") return ok([]);
      if (call.path === "/v2/orders" && call.method === "GET") return ok([]);
      return undefined;
    });
    const report = await runLiveSession(book.exchange, intent({ ...armed, entriesAllowed: true }));
    assert.equal(report.status, "daily-loss");
    assert.match(report.error ?? "", /configured 500\.00 INR limit/);
    assert.match(report.alert ?? "", /limit 500\.00/);
    assert.equal(book.calls.some((call) => call.method === "POST"), false);
  };
  await flatAt("99500");
  await flatAt("99499");

  const openAt = async (balance: string, confirmFlat: boolean) => {
    let reads = 0;
    const book = scripted((call) => {
      if (call.path === "/v2/wallet/transactions") return tradingPage(Number(balance) - 100_000);
      if (call.path === "/v2/wallet/balances") return ok([walletAt(balance)]);
      if (call.path === "/v2/positions/margined") return ok([shortRow]);
      if (call.path === "/v2/orders" && call.method === "GET") return ok([pendingStop(4)]);
      if (call.path === "/v2/positions") {
        reads += 1;
        const size = confirmFlat && reads > 1 ? 0 : -4;
        return ok({ size, product_id: 27, product_symbol: "BTCUSD", entry_price: "100", mark_price: "101" });
      }
      if (call.method === "POST") return ok({ id: 9, size: 4, unfilled_size: 0, state: "filled" });
      return undefined;
    });
    const report = await runLiveSession(book.exchange, intent(armed));
    const close = book.calls.find((call) => call.method === "POST" && call.body?.time_in_force === "ioc");
    assert.equal(close?.body?.reduce_only, "true");
    assert.equal(close?.body?.side, "buy");
    assert.notEqual(close?.body?.order_type, "market_order");
    assert.equal(book.calls.some((call) => call.body?.side === "sell"), false);
    if (confirmFlat) {
      assert.equal(report.status, "flattened");
      assert.equal(report.position, null);
      assert.equal(report.positionSize, 0);
      assert.equal(report.error, TRIAL_LOSS_CONFIRMED_FLAT);
    } else {
      assert.equal(report.status, "unprotected");
      assert.notEqual(report.status, "flattened");
      assert.equal(report.positionSize, -4);
      assert.equal(book.calls.filter((call) => call.method === "POST" && call.body?.time_in_force === "ioc").length, KILL_ATTEMPTS);
    }
    return report;
  };
  await openAt("99500", true);
  await openAt("99500", false);
  await openAt("99499", true);
  await openAt("99499", false);
});

test("trial expiry blocks a new entry, keeps a protected short, and raises an alert", async () => {
  const flat = scripted((call) => {
    if (call.path === "/v2/positions/margined") return ok([]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([]);
    return undefined;
  });
  const blocked = await runLiveSession(flat.exchange, intent({ entriesAllowed: false, trialExpired: true }));
  assert.equal(blocked.status, "entries-blocked");
  assert.equal(blocked.alert, TRIAL_EXPIRED_ALERT);
  assert.equal(flat.calls.some((call) => call.method === "POST"), false);

  const held = scripted((call) => {
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([pendingStop(4)]);
    return undefined;
  });
  const kept = await runLiveSession(
    held.exchange,
    intent({ entriesAllowed: false, trialExpired: true, riskApproved: true }),
  );
  assert.equal(kept.status, "protected");
  assert.equal(kept.positionSize, -4);
  assert.equal(kept.alert, TRIAL_EXPIRED_ALERT);
  assert.equal(held.calls.some((call) => call.method === "POST"), false);
});

test("floating open-position loss at the 500 INR cap triggers reduce-only flatten", async () => {
  let exposureReads = 0;
  const losingShort = { ...shortRow, mark_price: "102" };
  const book = scripted((call) => {
    if (call.path === "/v2/wallet/balances") return ok([{ ...walletRow, balance: "250000" }]);
    if (call.path === "/v2/positions/margined") return ok([losingShort]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([pendingStop(4)]);
    if (call.path === "/v2/positions") {
      exposureReads += 1;
      return ok(
        exposureReads > 1
          ? { size: 0, product_id: 27, product_symbol: "BTCUSD" }
          : { size: -4, product_id: 27, product_symbol: "BTCUSD", entry_price: "100", mark_price: "102" },
      );
    }
    if (call.method === "POST") return ok({ id: 99, size: 4, unfilled_size: 0, state: "filled" });
    return undefined;
  });
  const report = await runLiveSession(
    book.exchange,
    intent({ armedAvailableInr: 100_000, armedTotalInr: 250_000 }),
  );
  const close = book.calls.find((call) => call.method === "POST" && call.body?.time_in_force === "ioc");
  assert.equal(report.status, "flattened");
  assert.equal(report.positionSize, 0);
  assert.equal(report.error, TRIAL_LOSS_CONFIRMED_FLAT);
  assert.equal(report.walletLossInr, 680);
  assert.equal(close?.body?.reduce_only, "true");
  assert.equal(close?.body?.side, "buy");
  assert.equal(book.calls.some((call) => call.body?.side === "sell"), false);
});
