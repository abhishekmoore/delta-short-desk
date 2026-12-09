import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { createDeskWorker } from "./worker.ts";
import { assessTrial, TRIAL_MS, UNLOCK_VALUE } from "./live/gate.ts";
import { DELTA_INDIA_INR_PER_USD, usdFromInr } from "./live/fx.ts";
import { createDeltaExchange } from "./live/http.ts";
import { clientOrderId, entryOrder, protectionOrder, stableStopClientId } from "./live/orders.ts";
import { probeAccount } from "./live/probe.ts";
import { liveProductAllowed } from "./live/product.ts";
import { reconcile, stopCoversPosition } from "./live/reconcile.ts";
import { signaturePreimage, signDelta, redact } from "./live/sign.ts";
import { liveLeverage, marginBudget, measureDailyLoss, sizeIsolatedShort, vanillaOpenPnlInr } from "./live/size.ts";
import { testingRiskPolicy, testingSizingLimits } from "./live/testing-policy.ts";
import { marginModeFromSubaccounts } from "./live/margin.ts";
import { KILL_ATTEMPTS, runLiveSession, type LiveCall, type LiveIntent } from "./live/session.ts";
import { selectInrFuturesWallet } from "./live/wallet.ts";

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
  realized_pnl: "0",
  unrealized_pnl: "0",
  realized_funding: "0",
};

function pendingStop(size: number, patch: Record<string, unknown> = {}) {
  return {
    id: 1,
    product_id: 27,
    client_order_id: stableStopClientId("current", 27, 1),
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

function scripted(handler: (call: LiveCall) => unknown | undefined) {
  const calls: LiveCall[] = [];
  return {
    calls,
    exchange: {
      async call(input: LiveCall) {
        calls.push(input);
        const custom = handler(input);
        if (custom !== undefined) {
          if (input.path === "/v2/wallet/transactions") {
          const value = custom as Record<string, unknown>;
          return value && typeof value === "object" && "success" in value
            ? custom
            : { success: true, ...value };
        }
          return { success: true, result: custom };
        }
        if (input.path === "/v2/wallet/transactions") return { success: true, result: [], meta: { after: null, before: null } };
        if (input.path === "/v2/users/trading_preferences") return { success: true, result: { user_id: 42 } };
        if (input.path === "/v2/users/trading_preferences") return { success: true, result: { user_id: 42 } };
        if (input.path === "/v2/sub_accounts") {
          return {
            success: true,
            result: [{ id: 42, margin_mode: "isolated", is_sub_account: false, account_name: "Main" }],
          };
        }
        if (input.path === "/v2/wallet/balances") return { success: true, result: [walletRow] };
        return { success: true, result: null };
      },
    },
  };
}

test("signature preimage matches the Delta India method timestamp path query body string", () => {
  const preimage = signaturePreimage({
    method: "post",
    timestamp: "1700000000",
    path: "/v2/orders",
    body: '{"size":1}',
  });
  assert.equal(preimage, "POST1700000000/v2/orders{\"size\":1}");
  const secret = "test-secret";
  assert.equal(signDelta(secret, preimage), createHmac("sha256", secret).update(preimage).digest("hex"));
  assert.deepEqual(redact({ api_key: "k", signature: "s", nested: { secret: "x" }, size: 1 }), {
    api_key: "[redacted]",
    signature: "[redacted]",
    nested: { secret: "[redacted]" },
    size: 1,
  });
});

test("the signed client sends the key and signature and does not put the secret in the request", async () => {
  let seen: { url: string; headers: Headers; body: string | undefined } | null = null;
  const fetchImpl: typeof fetch = async (url, init) => {
    seen = {
      url: String(url),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
  };
  const exchange = createDeltaExchange({
    apiBase: "https://api.india.delta.exchange",
    apiKey: "key-1",
    apiSecret: "secret-1",
    now: () => 1_700_000_000_000,
    fetchImpl,
  });
  await exchange.call({ method: "GET", path: "/v2/wallet/balances" });
  assert.ok(seen);
  const captured = seen as { url: string; headers: Headers; body: string | undefined };
  assert.equal(captured.headers.get("api-key"), "key-1");
  assert.equal(captured.url.includes("secret-1"), false);
  assert.equal((captured.body ?? "").includes("secret-1"), false);
  assert.equal(captured.headers.get("signature")?.includes("secret-1"), false);
  assert.equal(captured.headers.get("timestamp"), "1700000000");
});

test("fixed 85 INR per USD sizes margin separately from planned loss", () => {
  assert.equal(DELTA_INDIA_INR_PER_USD, 85);
  assert.equal(Math.round(usdFromInr(15_000) * 100) / 100, 176.47);
  const wallet = selectInrFuturesWallet([
    { asset_symbol: "USD", available_balance: "999999", balance: "999999", user_id: 1 },
    walletRow,
  ]);
  assert.ok(!("error" in wallet));
  if ("error" in wallet) return;
  assert.equal(wallet.available, 100_000);
  assert.equal(wallet.asset, "INR");
  const usdOnly = selectInrFuturesWallet([{ asset_symbol: "USD", available_balance: "100", balance: "100", user_id: 7 }], 85);
  assert.ok(!("error" in usdOnly));
  if ("error" in usdOnly) return;
  assert.equal(usdOnly.available, 8_500);
  assert.equal(usdOnly.asset, "USD");
  const duplicate = selectInrFuturesWallet([walletRow, { ...walletRow, user_id: 9 }]);
  assert.equal("error" in duplicate && duplicate.error.includes("More than one"), true);
  const empty = selectInrFuturesWallet([{ ...walletRow, available_balance: "0" }]);
  assert.equal("error" in empty && empty.error.includes("zero"), true);
  const unconverted = selectInrFuturesWallet([{ asset_symbol: "USD", available_balance: "100", balance: "100", user_id: 7 }]);
  assert.equal("error" in unconverted, true);
  const inrZeroUsdFallback = selectInrFuturesWallet([
    { ...walletRow, available_balance: "0", balance: "0" },
    { asset_symbol: "USD", available_balance: "98.09", balance: "98.09", user_id: 42 },
  ], 85);
  assert.ok(!("error" in inrZeroUsdFallback));
  if (!("error" in inrZeroUsdFallback)) {
    assert.equal(inrZeroUsdFallback.asset, "USD");
    assert.equal(inrZeroUsdFallback.available, 8337.65);
    assert.equal(inrZeroUsdFallback.total, 8337.65);
    assert.equal(inrZeroUsdFallback.userId, 42);
  }
  const invalidInrUsdFallback = selectInrFuturesWallet([
    { ...walletRow, available_balance: "not-a-number", balance: "0" },
    { asset_symbol: "USD", available_balance: "98.09", balance: "98.09", user_id: 42 },
  ], 85);
  assert.ok(!("error" in invalidInrUsdFallback));
  if (!("error" in invalidInrUsdFallback)) assert.equal(invalidInrUsdFallback.available, 8337.65);
  const missingTotal = selectInrFuturesWallet([{ ...walletRow, balance: undefined }]);
  assert.equal("error" in missingTotal && missingTotal.error.includes("balance is missing or invalid"), true);
  const invalidTotal = selectInrFuturesWallet([{ ...walletRow, balance: "not-a-number" }]);
  assert.equal("error" in invalidTotal && invalidTotal.error.includes("balance is missing or invalid"), true);
  const nullTotal = selectInrFuturesWallet([{ ...walletRow, balance: null }]);
  assert.equal("error" in nullTotal && nullTotal.error.includes("balance is missing or invalid"), true);
  assert.equal(liveLeverage({
    ceiling: 5, configuredCap: 50, exchangeCap: 100 }), null);
  assert.equal(liveLeverage({
    ceiling: 5, configuredCap: 5, exchangeCap: 100 }), 5);
  assert.equal(liveLeverage({
    ceiling: 5, configuredCap: 3, exchangeCap: 100 }), 3);
  assert.equal(marginBudget(10_000, 0.05), 500);

  const cases = [
    { available: 10_000, qty: 1, margin: 425, notional: 850, loss: 85.935 },
    { available: 50_000, qty: 5, margin: 2125, notional: 4250, loss: 429.675 },
    { available: 100_000, qty: 11, margin: 4675, notional: 9350, loss: 945.285 },
  ];
  for (const row of cases) {
    const sized = sizeIsolatedShort({
    limits: testingSizingLimits(85),
      availableInr: row.available,
      armedAvailableInr: row.available,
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
    assert.ok(!("error" in sized));
    if ("error" in sized) return;
    assert.equal(sized.qty, row.qty);
    assert.equal(sized.leverage, 2);
    assert.equal(sized.marginInr, row.margin);
    assert.equal(sized.notionalInr, row.notional);
    assert.equal(sized.notionalInr, sized.marginInr * sized.leverage);
    assert.ok(Math.abs(sized.plannedLossInr - row.loss) < 1e-9);
    assert.ok(sized.plannedLossInr < sized.marginInr);
  }
  const btc = sizeIsolatedShort({
    limits: testingSizingLimits(85),
    availableInr: 10_000,
    armedAvailableInr: 10_000,
    remainingTrialInr: 10_000,
    leverage: 2,
    entryUsd: 100_000,
    stopUsd: 102_000,
    contractValue: 0.001,
    feeRate: 0.0005,
    fundingRate: 0.0001,
    minQty: 1,
    maxQty: null,
    riskApprovedQty: 10_000,
  });
  assert.equal("error" in btc, true);
  const tied = (tradingInr: number) => ({ complete: true as const, tradingInr, externalInr: 0, signedSumInr: tradingInr });
  const dropped = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 100_000,
    armedTotalInr: 100_000,
    currentTotalInr: 96_000,
    openPnlInr: 0,
    ledger: tied(-4_000),
  });
  assert.equal(dropped.measured, true);
  if (dropped.measured) {
    assert.equal(dropped.breached, true);
    assert.equal(dropped.lossInr, 4_000);
    assert.equal(dropped.limitInr, 500);
  }
  const unchanged = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 100_000,
    armedTotalInr: 100_000,
    currentTotalInr: 100_000,
    openPnlInr: 0,
    ledger: tied(0),
  });
  assert.equal(unchanged.measured, true);
  if (unchanged.measured) assert.equal(unchanged.breached, false);
  assert.equal(
    measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
      armedAvailableInr: 100_000,
      armedTotalInr: null,
      currentTotalInr: 100_000,
      openPnlInr: 0,
      ledger: tied(0),
    }).measured,
    false,
  );
  assert.equal(vanillaOpenPnlInr({
    inrPerUsd: 85, size: -1, contractValue: 1, entryUsd: 10, markUsd: 11 }), -85);
  assert.equal(vanillaOpenPnlInr({
    inrPerUsd: 85, size: -1, contractValue: null, entryUsd: 10, markUsd: 11 }), null);
  const mode = marginModeFromSubaccounts([{ id: "42", margin_mode: "isolated" }], 42, { success: true, result: { user_id: 42 } }, undefined);
  assert.equal("marginMode" in mode && mode.marginMode, "isolated");
  assert.equal("error" in marginModeFromSubaccounts([{ id: 7, margin_mode: "isolated" }], 42, { success: true, result: { user_id: 42 } }, undefined), true);
  const mainAccount = marginModeFromSubaccounts([], 42, { success: true, result: { user_id: 42 } }, "isolated");
  assert.deepEqual(mainAccount, { marginMode: "isolated", source: "manual_main_account_attestation" });
  const unconfirmedMain = marginModeFromSubaccounts([], 42, { success: true, result: { user_id: 42 } }, undefined);
  assert.equal("error" in unconfirmedMain, true);
  const wrongIdentity = marginModeFromSubaccounts([], 42, { success: true, result: { user_id: 7 } }, "isolated");
  assert.equal("error" in wrongIdentity, true);
});

test("order payloads match the documented limit, stop, reduce-only, and IOC fields", () => {
  assert.deepEqual(entryOrder({ productId: 27, qty: 3, limitPrice: "99.95", clientOrderId: "entry-1" }), {
    product_id: 27,
    size: 3,
    side: "sell",
    order_type: "limit_order",
    limit_price: "99.95",
    time_in_force: "ioc",
    reduce_only: "false",
    client_order_id: "entry-1",
  });
  assert.deepEqual(
    protectionOrder({
      productId: 27,
      qty: 3,
      stopPrice: "11",
      limitPrice: "11.0055",
      kind: "stop_loss_order",
      clientOrderId: "stop-1",
    }),
    {
      product_id: 27,
      size: 3,
      side: "buy",
      order_type: "limit_order",
      limit_price: "11.0055",
      stop_order_type: "stop_loss_order",
      stop_price: "11",
      stop_trigger_method: "mark_price",
      time_in_force: "gtc",
      reduce_only: "true",
      client_order_id: "stop-1",
    },
  );
  assert.equal(
    stopCoversPosition(
      {
        id: 1,
        clientOrderId: "expected-stop",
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
      },
      { productId: 27, size: -4 },
      { clientOrderId: "expected-stop", stopPrice: 11, limitPrice: 11.0055 },
    ),
    true,
  );
  assert.equal(
    stopCoversPosition(
      {
        id: 1,
        clientOrderId: "expected-stop",
        productId: 27,
        stopOrderType: "stop_loss_order",
        stopPrice: 11,
        stopTriggerMethod: "mark_price",
        orderType: "limit_order",
        limitPrice: 11.0055,
        reduceOnly: true,
        side: "buy",
        size: 4,
        state: "",
      },
      { productId: 27, size: -4 },
      { clientOrderId: "expected-stop", stopPrice: 11, limitPrice: 11.0055 },
    ),
    false,
  );
  const expectedPosition = { productId: 27, size: -4 };
  const expectedStop = { clientOrderId: "expected-stop", stopPrice: 11, limitPrice: 11.0055 };
  const staleStop = {
    id: 2, clientOrderId: "old-generation", productId: 27,
    stopOrderType: "stop_loss_order", stopPrice: 11, stopTriggerMethod: "mark_price",
    orderType: "limit_order", limitPrice: 11.0055, reduceOnly: true, side: "buy", size: 4, state: "pending",
  };
  const wrongPriceStop = { ...staleStop, clientOrderId: "expected-stop", stopPrice: 10.5 };
  const currentStop = { ...staleStop, clientOrderId: "expected-stop" };
  assert.equal(stopCoversPosition(staleStop, expectedPosition, expectedStop), false);
  assert.equal(stopCoversPosition(wrongPriceStop, expectedPosition, expectedStop), false);
  assert.equal(stopCoversPosition(currentStop, expectedPosition, expectedStop), true);
});

test("open loss still triggers the fixed cap when external cashflows make wallet drawdown unmeasurable", async () => {
  let exposureReads = 0;
  const book = scripted((call) => {
    if (call.path === "/v2/wallet/transactions") {
      return { success: true, result: [{ transaction_type: "deposit", amount: "5000", asset_symbol: "INR" }], meta: { after: null, before: null } };
    }
    if (call.path === "/v2/positions/margined") return [{ ...shortRow, mark_price: "102" }];
    if (call.path === "/v2/orders") return [pendingStop(4)];
    if (call.path === "/v2/positions") {
      exposureReads += 1;
      return exposureReads > 1
        ? { size: 0, product_id: 27, product_symbol: "BTCUSD" }
        : { size: -4, product_id: 27, product_symbol: "BTCUSD", entry_price: "100", mark_price: "102" };
    }
    if (call.method === "POST") return { id: 91, size: 4, unfilled_size: 0, state: "filled" };
    return undefined;
  });
  const report = await runLiveSession(book.exchange, intent());
  assert.equal(report.status, "flattened", report.error ?? report.alert ?? "no report details");
  assert.match(report.error ?? "", /configured loss limit of 500\.00 INR/);
  assert.equal(book.calls.some((call) => call.body?.reduce_only === "true"), true);
  assert.equal(book.calls.some((call) => call.body?.side === "sell"), false);
});

test("live management refreshes position size, entry and mark before measuring risk", async () => {
  const fresh = scripted((call) => {
    if (call.path === "/v2/positions/margined") return [shortRow];
    if (call.path === "/v2/positions" && call.query === "product_id=27") return { size: -3, entry_price: "100" };
    if (call.path === "/v2/tickers/BTCUSD") return { symbol: "BTCUSD", mark_price: "100", timestamp: 1_700_000_000 };
    if (call.path === "/v2/orders") return [pendingStop(3)];
    return undefined;
  });
  const report = await runLiveSession(fresh.exchange, intent({ requireFreshPositionData: true }));
  assert.equal(report.status, "protected");
  assert.equal(report.positionSize, -3);
  assert.equal(report.position?.entryPrice, 100);
  assert.equal(report.position?.markPrice, 100);
  assert.equal(report.openPnlInr, 0);
  assert.equal(fresh.calls.some((call) => call.path === "/v2/positions" && call.query === "product_id=27"), true);
  assert.equal(fresh.calls.some((call) => call.path === "/v2/tickers/BTCUSD"), true);

  const stale = scripted((call) => {
    if (call.path === "/v2/positions/margined") return [shortRow];
    if (call.path === "/v2/positions" && call.query === "product_id=27") return { size: -4, entry_price: "100" };
    if (call.path === "/v2/tickers/BTCUSD") return { symbol: "BTCUSD", mark_price: "100", timestamp: 1_699_999_980 };
    return undefined;
  });
  const rejected = await runLiveSession(stale.exchange, intent({ requireFreshPositionData: true }));
  assert.equal(rejected.status, "unconfirmed");
  assert.match(rejected.error ?? "", /missing or stale/);
  assert.equal(stale.calls.some((call) => call.method !== "GET"), false);
});

test("external wallet cashflows and incomplete transaction history block trial entries", async () => {
  const external = scripted((call) => {
    if (call.path === "/v2/wallet/transactions") {
      return { success: true, result: [{ transaction_type: "deposit", amount: "1000", asset_symbol: "INR" }], meta: { after: null, before: null } };
    }
    if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return [];
    return undefined;
  });
  const deposit = await runLiveSession(external.exchange, intent());
  assert.equal(deposit.status, "blocked");
  assert.match(deposit.error ?? "", /does not match the ledger/);
  assert.match(deposit.error ?? "", /loss guard is unavailable/);
  assert.equal(external.calls.some((call) => call.method !== "GET"), false);
  const txRead = external.calls.find((call) => call.path === "/v2/wallet/transactions");
  assert.match(txRead?.query ?? "", /start_time=1700000000000000/);

  const paginated = scripted((call) => {
    if (call.path === "/v2/wallet/transactions") {
      return { success: true, result: [], meta: { after: "next-page", before: null } };
    }
    if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return [];
    return undefined;
  });
  const incomplete = await runLiveSession(paginated.exchange, intent());
  assert.equal(incomplete.status, "blocked");
  assert.match(incomplete.error ?? "", /paginated/);
  assert.equal(paginated.calls.some((call) => call.method !== "GET"), false);

  const unknown = scripted((call) => {
    if (call.path === "/v2/wallet/transactions") {
      return { success: true, result: [{ transaction_type: "not_a_real_type", amount: "1", asset_symbol: "INR" }], meta: { after: null, before: null } };
    }
    if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return [];
    return undefined;
  });
  const unknownType = await runLiveSession(unknown.exchange, intent());
  assert.equal(unknownType.status, "blocked");
  assert.match(unknownType.error ?? "", /Unknown wallet transaction type/);
  assert.match(unknownType.error ?? "", /not ignored/);
  assert.equal(unknown.calls.some((call) => call.method !== "GET"), false);

  const reconciled = scripted((call) => {
    if (call.path === "/v2/wallet/balances") return [{ ...walletRow, balance: "251000" }];
    if (call.path === "/v2/wallet/transactions") {
      return { success: true, result: [{ transaction_type: "deposit", amount: "1000", asset_symbol: "INR" }], meta: { after: null, before: null } };
    }
    if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return [];
    return undefined;
  });
  const funded = await runLiveSession(reconciled.exchange, intent({ entriesAllowed: false }));
  assert.equal(funded.status, "entries-blocked");
  assert.equal(funded.walletLossInr, 0);
  assert.doesNotMatch(funded.error ?? "", /Unknown wallet transaction/);
  assert.equal(reconciled.calls.some((call) => call.method === "POST"), false);

  const generic = scripted((call) => {
    if (call.path === "/v2/wallet/balances") return [{ ...walletRow, balance: "249500" }];
    if (call.path === "/v2/wallet/transactions") {
      return { success: true, result: [{ transaction_type: "cashflow", amount: "-500", asset_symbol: "INR" }], meta: { after: null, before: null } };
    }
    if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return [];
    return undefined;
  });
  const genericLoss = await runLiveSession(generic.exchange, intent());
  assert.equal(genericLoss.status, "blocked");
  assert.match(genericLoss.error ?? "", /cashflow/);
  assert.match(genericLoss.error ?? "", /not counted and not ignored/);
  assert.equal(generic.calls.some((call) => call.method === "POST"), false);

  const foreign = scripted((call) => {
    if (call.path === "/v2/wallet/balances") return [{ ...walletRow, balance: "249400" }];
    if (call.path === "/v2/wallet/transactions") {
      return { success: true, result: [{ transaction_type: "settlement", amount: "-600", asset_symbol: "USD" }], meta: { after: null, before: null } };
    }
    if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return [];
    return undefined;
  });
  const foreignLoss = await runLiveSession(foreign.exchange, intent());
  assert.equal(foreignLoss.status, "blocked");
  assert.match(foreignLoss.error ?? "", /not the selected INR wallet/);
  assert.equal(foreign.calls.some((call) => call.method === "POST"), false);
});

test("a rejected proposal and a non-isolated account never reach the order endpoint", async () => {
  const rejected = scripted((call) => {
    if (call.path === "/v2/profile") return { margin_mode: "isolated" };
    if (call.path === "/v2/wallet/balances") return [walletRow];
    if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return [];
    return undefined;
  });
  const report = await runLiveSession(rejected.exchange, intent({ riskApproved: false }));
  assert.equal(report.status, "risk-rejected");
  assert.equal(rejected.calls.some((call) => call.method === "POST"), false);

  const portfolio = scripted((call) => {
    if (call.path === "/v2/sub_accounts") return [{ id: 42, margin_mode: "portfolio", is_sub_account: false }];
    if (call.path === "/v2/wallet/balances") return [walletRow];
    if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return [];
    return undefined;
  });
  const blocked = await runLiveSession(portfolio.exchange, intent());
  assert.equal(blocked.status, "blocked");
  assert.equal(portfolio.calls.some((call) => call.method !== "GET"), false);
  assert.equal(blocked.error?.includes("not isolated"), true);
});

test("an expired trial does not enter, and a protected short is not force-closed", async () => {
  const expired = scripted((call) => {
    if (call.path === "/v2/profile") return { margin_mode: "isolated" };
    if (call.path === "/v2/wallet/balances") return [walletRow];
    if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return [];
    return undefined;
  });
  const blocked = await runLiveSession(expired.exchange, intent({ entriesAllowed: false }));
  assert.equal(blocked.status, "entries-blocked");
  assert.equal(expired.calls.some((call) => call.method === "POST"), false);
  assert.equal(
    assessTrial({
      unlock: UNLOCK_VALUE,
      now: 5_000 + TRIAL_MS,
      killed: false,
      trial: {
        id: "current",
        armedAt: 5_000,
        expiresAt: 5_000 + TRIAL_MS,
        killedAt: null,
        releasedAt: null,
        armedAvailableInr: 100_000,
        armedTotalInr: null,
      },
    }).entriesAllowed,
    false,
  );

  const held = scripted((call) => {
    if (call.path === "/v2/profile") return { margin_mode: "isolated" };
    if (call.path === "/v2/wallet/balances") return [walletRow];
    if (call.path === "/v2/positions/margined") return [{ ...shortRow, unrealized_pnl: "1" }];
    if (call.path === "/v2/orders") return [pendingStop(4)];
    return undefined;
  });
  const kept = await runLiveSession(held.exchange, intent({ entriesAllowed: false, riskApproved: true }));
  assert.equal(kept.status, "protected");
  assert.equal(held.calls.some((call) => call.method === "POST"), false);
  assert.deepEqual(
    held.calls.slice(0, 4).map((call) => call.method),
    ["GET", "GET", "GET", "GET"],
  );
});

test("kill is flattened only when the position read is flat, otherwise it stays unprotected", async () => {
  let covers = 0;
  const kill = scripted((call) => {
    if (call.method === "POST" && call.body?.time_in_force === "ioc") covers += 1;
    if (call.path === "/v2/profile") return { margin_mode: "isolated" };
    if (call.path === "/v2/wallet/balances") return [walletRow];
    if (call.path === "/v2/positions/margined") return [shortRow];
    if (call.path === "/v2/orders") return [pendingStop(4)];
    if (call.path === "/v2/positions") return covers > 0 ? { size: 0, entry_price: "100" } : { size: -4 };
    return undefined;
  });
  const killed = await runLiveSession(kill.exchange, intent({ kill: true, stopUsd: 110, symbol: "BTCUSD" }));
  assert.equal(killed.status, "flattened");
  assert.equal(killed.positionSize, 0);
  const flat = kill.calls.find((call) => call.method === "POST" && call.body?.reduce_only === "true");
  assert.equal(flat?.body?.side, "buy");
  assert.equal(flat?.body?.order_type, "limit_order");
  assert.equal(flat?.body?.time_in_force, "ioc");

  const missed = scripted((call) => {
    if (call.path === "/v2/profile") return { margin_mode: "isolated" };
    if (call.path === "/v2/wallet/balances") return [walletRow];
    if (call.path === "/v2/positions/margined") return [shortRow];
    if (call.path === "/v2/orders") return [pendingStop(4)];
    if (call.path === "/v2/positions") return { size: -4 };
    return undefined;
  });
  const open = await runLiveSession(missed.exchange, intent({ kill: true }));
  assert.equal(open.status, "unprotected");
  assert.equal(open.alert?.includes("UNPROTECTED"), true);
  assert.equal(open.alert?.includes("retry"), true);
  assert.equal(missed.calls.filter((call) => call.method === "POST" && call.path === "/v2/orders").length, KILL_ATTEMPTS);
  const again = await runLiveSession(missed.exchange, intent({ kill: true }));
  assert.equal(again.status, "unprotected");
  assert.equal(missed.calls.filter((call) => call.method === "POST" && call.path === "/v2/orders").length, KILL_ATTEMPTS * 2);
});

test("a partial fill is protected only for the filled size, and a duplicate client id is not resent", async () => {
  let stopSize = 0;
  let currentLeverage = "200";
  const partial = scripted((call) => {
    if (call.path === "/v2/profile") return { margin_mode: "isolated" };
    if (call.path === "/v2/wallet/balances") return [walletRow];
    if (call.path === "/v2/positions/margined") return [];
    if (call.path.startsWith("/v2/orders/client_order_id/")) return null;
    if (call.path.endsWith("/orders/leverage") && call.method === "GET") return { leverage: currentLeverage };
    if (call.path.endsWith("/orders/leverage") && call.method === "POST") {
      currentLeverage = String(call.body?.leverage);
      return { leverage: currentLeverage };
    }
    if (call.body?.side === "sell") {
      const size = Number(call.body.size);
      return { id: 7, size, unfilled_size: size - 4 };
    }
    if (call.path === "/v2/positions") {
      return { size: -4, product_id: 27, product_symbol: "BTCUSD", entry_price: "10", mark_price: "10" };
    }
    if (call.body?.stop_order_type === "stop_loss_order") {
      stopSize = Number(call.body.size);
      return { id: 8 };
    }
    if (call.path === "/v2/orders") {
      return stopSize ? [{ ...pendingStop(stopSize), product_id: 27 }] : [];
    }
    return undefined;
  });
  const opened = await runLiveSession(partial.exchange, intent());
  assert.equal(opened.status, "protected");
  assert.equal(stopSize, 4);
  assert.equal(opened.positionSize, -4);
  const stop = partial.calls.find((call) => call.body?.stop_order_type === "stop_loss_order");
  assert.equal(stop?.body?.size, 4);
  assert.equal(partial.calls.some((call) => call.path === "/v2/users/margin_mode"), false);
  const leverage = partial.calls.find((call) => call.method === "POST" && call.path.endsWith("/orders/leverage"));
  assert.equal(leverage?.body?.leverage, "2");

  const id = clientOrderId("current", "BTCUSD", 1, "entry");
  const duplicate = scripted((call) => {
    if (call.path === "/v2/profile") return { margin_mode: "isolated" };
    if (call.path === "/v2/wallet/balances") return [walletRow];
    if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return [];
    if (call.path.startsWith("/v2/orders/client_order_id/")) return { id: 55, client_order_id: id };
    return undefined;
  });
  const skipped = await runLiveSession(duplicate.exchange, intent());
  assert.equal(skipped.status, "skip-duplicate");
  assert.equal(duplicate.calls.some((call) => call.method === "POST" && call.path === "/v2/orders"), false);
});

test("entry is blocked unless the exchange confirms the exact configured leverage after setting it", async () => {
  let leverageReads = 0;
  const mismatch = scripted((call) => {
    if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return [];
    if (call.path.endsWith("/orders/leverage") && call.method === "GET") {
      leverageReads += 1;
      return { leverage: leverageReads === 1 ? "25" : "25" };
    }
    if (call.path.endsWith("/orders/leverage") && call.method === "POST") {
      return { leverage: String(call.body?.leverage) }; // A successful write acknowledgement is not proof of effective leverage.
    }
    if (call.path.startsWith("/v2/orders/client_order_id/")) return null;
    return undefined;
  });
  const report = await runLiveSession(mismatch.exchange, intent());
  assert.equal(report.status, "blocked");
  assert.match(report.error ?? "", /requested 2x, exchange reports 25x/);
  assert.equal(leverageReads, 2);
  assert.equal(
    mismatch.calls.some((call) => call.method === "POST" && call.path === "/v2/orders" && call.body?.side === "sell"),
    false,
  );

  const unreadable = scripted((call) => {
    if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return [];
    if (call.path.endsWith("/orders/leverage") && call.method === "GET") throw new Error("read failed");
    return undefined;
  });
  const failedRead = await runLiveSession(unreadable.exchange, intent());
  assert.equal(failedRead.status, "blocked");
  assert.match(failedRead.error ?? "", /Could not set and verify/);
  assert.equal(
    unreadable.calls.some((call) => call.method === "POST" && call.path === "/v2/orders" && call.body?.side === "sell"),
    false,
  );
});

test("startup reconciliation refuses a new entry while a short is already open", async () => {
  const phases: string[] = [];
  const worker = createDeskWorker({
    intervalMs: 60_000,
    schedule: () => ({ cancel() {} }),
    run: async (phase) => {
      phases.push(phase);
    },
  });
  await worker.start();
  worker.stop();
  assert.deepEqual(phases.slice(0, 2), ["manage", "full"]);

  const existing = scripted((call) => {
    if (call.path === "/v2/profile") return { margin_mode: "isolated" };
    if (call.path === "/v2/wallet/balances") return [walletRow];
    if (call.path === "/v2/positions/margined") return [shortRow];
    if (call.path === "/v2/orders") return [];
    if (call.path === "/v2/positions") return { size: 0 };
    return undefined;
  });
  const managed = await runLiveSession(existing.exchange, intent({ riskApproved: true }));
  assert.equal(existing.calls.some((call) => call.body?.side === "sell"), false);
  assert.equal(existing.calls[0]?.method, "GET");
  assert.ok(managed.status === "flattened" || managed.status === "unprotected" || managed.status === "stop-restored");

  const naked = reconcile({
    positions: [
      {
        productId: 27,
        symbol: "BTCUSD",
        size: -2,
        marginMode: "isolated",
        entryPrice: 100,
        realizedPnl: 0,
        unrealizedPnl: 0,
        realizedFunding: 0,
        quotingAsset: "USD",
        settlingAsset: "USD",
        markPrice: 11,
        contractValue: 1,
      },
    ],
    orders: [],
    entryClientId: "abc",
    expectedStop: null,
  });
  assert.equal(naked.action, "needs-stop");
  assert.equal(
    liveProductAllowed({
      apiBase: "https://api.delta.exchange",
      settlingAsset: "USD",
      quotingAsset: "USD",
      contractType: "perpetual_futures",
      notionalType: "vanilla",
      tradable: true,
      tradableReason: null,
    }).ok,
    false,
  );
});

test("the read-only probe never places or cancels an order", async () => {
  const calls: LiveCall[] = [];
  const btc = {
    id: 27,
    symbol: "BTCUSD",
    contract_type: "perpetual_futures",
    notional_type: "vanilla",
    contract_value: "0.001",
    settling_asset: { symbol: "USD" },
    quoting_asset: { symbol: "USD" },
    state: "live",
  };
  const report = await probeAccount(
    {
      async call(input) {
        calls.push(input);
        if (input.method !== "GET") throw new Error("probe sent a write");
        if (input.path === "/v2/users/trading_preferences") return { success: true, result: { user_id: 42 } };
        if (input.path === "/v2/sub_accounts") {
          return { success: true, result: [{ id: 42, margin_mode: "isolated", is_sub_account: false }] };
        }
        if (input.path === "/v2/wallet/balances") return { success: true, result: [walletRow] };
        if (input.path === "/v2/positions/margined") return { success: true, result: [shortRow] };
        if (input.path === "/v2/products") return { success: true, result: [btc] };
        if (input.path === "/v2/products/BTCUSD") return { success: true, result: btc };
        if (input.path.endsWith("/orders/leverage")) return { success: true, result: { leverage: "2" } };
        return { success: true, result: [] };
      },
    },
    27,
  );
  assert.equal(report.readOnly, true);
  assert.equal(report.suitable, false);
  assert.equal(report.positionCount, 1);
  assert.equal(report.marginMode, "isolated");
  assert.equal(report.walletUserId, 42);
  assert.deepEqual(report.marginAccounts, [
    { id: 42, isSubAccount: false, marginMode: "isolated", matchesWalletUserId: true },
  ]);
  assert.equal(report.leverage, "2");
  assert.equal(report.product?.symbol, "BTCUSD");
  assert.equal(report.product?.settlingAsset, "USD");
  assert.equal(report.product?.contractValue, "0.001");
  assert.equal(report.host, "https://api.india.delta.exchange");
  assert.equal(calls.every((call) => call.method === "GET"), true);
  assert.equal(calls.some((call) => call.path === "/v2/products"), true);
  assert.equal(calls.some((call) => call.path === "/v2/profile"), false);
  assert.equal(calls.some((call) => call.path === "/v2/sub_accounts"), true);
  assert.equal(JSON.stringify(report).includes("secret"), false);
});

test("the probe accepts only an explicit empty book and refuses an unreadable one", async () => {
  const calls: LiveCall[] = [];
  const probe = async (books: { positions: unknown; orders: unknown }) => {
    calls.length = 0;
    return probeAccount(
      {
        async call(input) {
          calls.push(input);
          if (input.method !== "GET") throw new Error("probe sent a write");
          if (input.path === "/v2/wallet/balances") return { success: true, result: [walletRow] };
          if (input.path === "/v2/users/trading_preferences") return { success: true, result: { user_id: 42 } };
          if (input.path === "/v2/sub_accounts") {
            return { success: true, result: [{ id: 42, margin_mode: "isolated" }] };
          }
          if (input.path === "/v2/positions/margined") return books.positions;
          if (input.path === "/v2/orders") return books.orders;
          if (input.path === "/v2/products") return { success: true, result: [] };
          return { success: true, result: [] };
        },
      },
      null,
    );
  };
  const flat = await probe({ positions: { success: true, result: [] }, orders: [] });
  assert.equal(flat.suitable, true);
  assert.equal(flat.positionCount, 0);
  assert.equal(flat.orderCount, 0);
  assert.match(flat.reason, /Flat isolated account/);
  assert.equal(calls.every((call) => call.method === "GET"), true);

  const unread = [
    { positions: { success: true, result: [{ size: "nope" }] }, orders: [] },
    { positions: { success: true, result: [shortRow, { product_id: 28, product_symbol: "ETHUSD" }] }, orders: [] },
    { positions: { success: true }, orders: [] },
    { positions: { success: false, result: [] }, orders: [] },
    { positions: { success: true, result: { positions: [] } }, orders: [] },
    { positions: [], orders: { success: true, result: [{ id: 1, product_id: 27 }] } },
    { positions: [], orders: { success: true, result: [pendingStop(1), { id: 2 }] } },
    { positions: [], orders: { success: false, result: [] } },
    { positions: [], orders: { success: true } },
    { positions: [], orders: { success: true, result: { orders: [] } } },
    { positions: [], orders: Array.from({ length: 100 }, () => pendingStop(1)) },
  ];
  for (const books of unread) {
    const report = await probe(books);
    assert.equal(report.suitable, false);
    assert.doesNotMatch(report.reason, /Flat isolated account/);
    assert.match(report.reason, /not treated as (flat|empty)/);
    assert.equal(calls.every((call) => call.method === "GET"), true);
    assert.equal(calls.some((call) => /orders|positions|margin|leverage/i.test(call.path) && call.method !== "GET"), false);
  }
});

test("a rejected or malformed wallet or margin payload is not a balance", async () => {
  const calls: LiveCall[] = [];
  const probe = async (wallet: unknown, margin: unknown) => {
    calls.length = 0;
    return probeAccount(
      {
        async call(input) {
          calls.push(input);
          if (input.method !== "GET") throw new Error("probe sent a write");
          if (input.path === "/v2/wallet/balances") return wallet;
          if (input.path === "/v2/users/trading_preferences") return { success: true, result: { user_id: 42 } };
          if (input.path === "/v2/sub_accounts") return margin;
          if (input.path === "/v2/positions/margined" || input.path === "/v2/orders") return { success: true, result: [] };
          if (input.path === "/v2/products") return { success: true, result: [] };
          return { success: true, result: [] };
        },
      },
      null,
    );
  };
  const isolated = { success: true, result: [{ id: 42, margin_mode: "isolated" }] };
  const rejectedWallet = await probe({ success: false, result: [walletRow] }, isolated);
  assert.equal(rejectedWallet.suitable, false);
  assert.equal(rejectedWallet.walletAvailableInr, null);
  assert.match(rejectedWallet.reason, /rejected/);
  const missingWallet = await probe({ success: true }, isolated);
  assert.equal(missingWallet.suitable, false);
  assert.equal(missingWallet.walletAvailableInr, null);
  assert.match(missingWallet.reason, /no result/);
  const malformedWallet = await probe({ success: true, result: { available_balance: "100000", user_id: 42 } }, isolated);
  assert.equal(malformedWallet.suitable, false);
  assert.match(malformedWallet.reason, /not a list/);
  const rejectedMargin = await probe(
    { success: true, result: [walletRow] },
    { success: false, result: [{ id: 42, margin_mode: "isolated" }] },
  );
  assert.equal(rejectedMargin.suitable, false);
  assert.equal(rejectedMargin.marginMode, null);
  assert.match(rejectedMargin.reason, /rejected/);
  const malformedMargin = await probe({ success: true, result: [walletRow] }, { success: true, result: { margin_mode: "isolated" } });
  assert.equal(malformedMargin.suitable, false);
  assert.equal(malformedMargin.marginMode, null);
  assert.equal(calls.every((call) => call.method === "GET"), true);
});

test("trial loss uses computed open mark PnL, not unlabeled API pnl fields, and flattens at the cap", async () => {
  const blind = scripted((call) => {
    if (call.path === "/v2/wallet/balances") return [walletRow];
    if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return [];
    return undefined;
  });
  const blocked = await runLiveSession(blind.exchange, intent({ armedTotalInr: null }));
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.error ?? "", /Position pnl fields are not used/);
  assert.equal(blind.calls.some((call) => call.method === "POST"), false);
  assert.equal(blind.calls.some((call) => call.path === "/v2/profile"), false);

  const rich = scripted((call) => {
    if (call.path === "/v2/wallet/transactions") {
      return { success: true, result: [{ transaction_type: "settlement", amount: "-4000", asset_symbol: "INR" }], meta: { after: null, before: null } };
    }
    if (call.path === "/v2/wallet/balances") return [{ ...walletRow, balance: "96000", available_balance: "96000" }];
    if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return [];
    return undefined;
  });
  const halted = await runLiveSession(rich.exchange, intent({ armedAvailableInr: 100_000, armedTotalInr: 100_000 }));
  assert.equal(halted.status, "daily-loss");
  assert.equal(rich.calls.some((call) => call.method === "POST"), false);

  let positionReads = 0;
  const marked = scripted((call) => {
    if (call.path === "/v2/wallet/balances") return [walletRow];
    if (call.path === "/v2/positions/margined") {
      return [{ ...shortRow, size: -100, entry_price: "10", mark_price: "11", contract_value: "1", realized_pnl: "-999999" }];
    }
    if (call.path === "/v2/orders") return [pendingStop(100)];
    if (call.path === "/v2/positions") {
      positionReads += 1;
      return { size: positionReads === 1 ? -100 : 0, product_id: 27, product_symbol: "BTCUSD", entry_price: "10", mark_price: "11" };
    }
    if (call.method === "POST") return { id: 9, size: 100, unfilled_size: 0, state: "filled" };
    return undefined;
  });
  const closed = await runLiveSession(marked.exchange, intent({ entriesAllowed: false }));
  assert.equal(closed.status, "flattened");
  assert.equal(closed.openPnlInr, -8500);
  assert.equal(closed.walletLossInr, 8500);
  assert.equal(closed.realizedPnlUsd, null);
  assert.equal(marked.calls.some((call) => call.method === "POST" && call.body?.reduce_only === "true"), true);
});
