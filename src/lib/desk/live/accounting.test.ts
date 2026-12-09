import assert from "node:assert/strict";
import { test } from "node:test";
import { contractCurrency, inrMarkPnl } from "./accounting.ts";
import { parsePosition } from "./reconcile.ts";
import { selectInrFuturesWallet } from "./wallet.ts";
import { clientOrderId, entryOrder, protectionOrder, stableStopClientId } from "./orders.ts";
import { readRiskPolicy } from "./risk-policy.ts";
import { measureDailyLoss } from "./size.ts";

test("missing or garbage position pnl is not zero and is not added to the INR mark", () => {
  const missing = parsePosition({ product_id: 27, product_symbol: "BTCUSD", size: -1, entry_price: "10", mark_price: "11" });
  assert.ok(missing);
  if (!missing) return;
  assert.equal(missing.realizedPnl, null);
  assert.equal(missing.unrealizedPnl, null);
  assert.equal(missing.realizedFunding, null);
  const garbage = parsePosition({
    product_id: 27,
    product_symbol: "BTCUSD",
    size: -1,
    realized_pnl: "not-a-number",
    unrealized_pnl: { bad: true },
    realized_funding: "",
  });
  assert.equal(garbage?.realizedPnl, null);
  assert.equal(garbage?.unrealizedPnl, null);
  const labeled = parsePosition({
    product_id: 27,
    product_symbol: "BTCUSD",
    size: -1,
    entry_price: "10",
    mark_price: "11",
    contract_value: "1",
    realized_pnl: "-999999",
    unrealized_pnl: "0",
    product: { quoting_asset: { symbol: "USD" }, settling_asset: { symbol: "USD" } },
  });
  assert.equal(labeled?.realizedPnl, -999999);
  assert.equal(labeled?.unrealizedPnl, 0);
  assert.equal(labeled?.quotingAsset, "USD");
  const marked = inrMarkPnl({
    size: -1,
    contractValue: 1,
    entry: 10,
    mark: 11,
    quotingAsset: "USD",
    settlingAsset: "USD",
    inrPerUsd: 85,
    positionRealizedPnl: labeled?.realizedPnl ?? null,
    positionUnrealizedPnl: labeled?.unrealizedPnl ?? null,
  });
  assert.equal(marked.positionPnlAdded, false);
  assert.equal(marked.inr, -85);
  assert.notEqual(marked.inr, -999999);
});

test("INR settlement is not converted and an unknown or USD contract without a rate fails closed", () => {
  assert.equal(contractCurrency("usd", "USD"), "USD");
  assert.equal(contractCurrency("INR", "INR"), "INR");
  assert.equal(contractCurrency("USD", "INR"), null);
  assert.equal(contractCurrency("BTCUSD", "BTCUSD"), null);
  assert.equal(contractCurrency("USD", "BTC"), null);
  assert.equal(contractCurrency("", "USD"), null);
  const inr = inrMarkPnl({
    size: -2,
    contractValue: 1,
    entry: 10,
    mark: 11,
    quotingAsset: "INR",
    settlingAsset: "INR",
    inrPerUsd: 85,
    positionRealizedPnl: -50,
    positionUnrealizedPnl: -50,
  });
  assert.equal(inr.inr, -2);
  assert.equal(inr.positionPnlAdded, false);
  const noRate = inrMarkPnl({
    size: -1,
    contractValue: 1,
    entry: 10,
    mark: 11,
    quotingAsset: "USD",
    settlingAsset: "USD",
    inrPerUsd: null,
    positionRealizedPnl: 0,
    positionUnrealizedPnl: 0,
  });
  assert.equal(noRate.inr, null);
  assert.match(noRate.reason ?? "", /No live FX print/);
  const unknown = inrMarkPnl({
    size: -1,
    contractValue: 1,
    entry: 10,
    mark: 11,
    quotingAsset: null,
    settlingAsset: null,
    inrPerUsd: 85,
    positionRealizedPnl: null,
    positionUnrealizedPnl: null,
  });
  assert.equal(unknown.inr, null);
  assert.match(unknown.reason ?? "", /do not identify USD or INR/);
});

test("USD and unknown wallet assets are not treated as INR without an explicit rate", () => {
  const usd = selectInrFuturesWallet([{ asset_symbol: "USD", available_balance: "100", balance: "100", user_id: 7 }]);
  assert.equal("error" in usd, true);
  if (!("error" in usd)) return;
  assert.match(usd.error, /not converted/);
  const converted = selectInrFuturesWallet(
    [{ asset_symbol: "USD", available_balance: "100", balance: "100", user_id: 7 }],
    85,
  );
  assert.equal("error" in converted, false);
  if ("error" in converted) return;
  assert.equal(converted.asset, "USD");
  assert.equal(converted.available, 8500);
  assert.match(converted.unitNote, /not a live FX print/);
  const usdt = selectInrFuturesWallet([{ asset_symbol: "USDT", available_balance: "100", balance: "100", user_id: 7 }]);
  assert.equal("error" in usdt, true);
  const blank = selectInrFuturesWallet([{ asset_symbol: "", available_balance: "100", balance: "100", user_id: 7 }]);
  assert.equal("error" in blank, true);
});

test("fees and a ledger that cannot be reconciled do not invent a loss from unlabeled pnl", () => {
  const loss = measureDailyLoss({
    armedAvailableInr: 100_000,
    armedTotalInr: 100_000,
    currentTotalInr: 99_000,
    openPnlInr: -10,
    ledger: { complete: true, tradingInr: 0, externalInr: 0, signedSumInr: 0 },
    dailyLossInr: 500,
    drawdownLossInr: 12_000,
  });
  assert.equal(loss.measured, false);
  if (loss.measured) return;
  assert.match(loss.reason, /does not match the ledger/);
  const flat = inrMarkPnl({
    size: 0,
    contractValue: null,
    entry: null,
    mark: null,
    quotingAsset: null,
    settlingAsset: null,
    inrPerUsd: null,
    positionRealizedPnl: -1,
    positionUnrealizedPnl: -1,
  });
  assert.equal(flat.inr, 0);
  assert.equal(flat.positionPnlAdded, false);
});

test("order identity, partial-fill inputs, and a missing risk policy stay fail-closed", () => {
  const entryId = clientOrderId("current", "BTCUSD", 1, "entry");
  const again = clientOrderId("current", "BTCUSD", 1, "entry");
  assert.equal(entryId, again);
  assert.ok(entryId.length <= 32);
  assert.equal(stableStopClientId("current", 27, 1), stableStopClientId("current", 27, 1));
  const entry = entryOrder({ productId: 27, qty: 1, limitPrice: "10", clientOrderId: entryId });
  assert.equal(entry.reduce_only, "false");
  assert.equal(entry.time_in_force, "ioc");
  assert.equal(entry.side, "sell");
  const stop = protectionOrder({
    productId: 27,
    qty: 1,
    stopPrice: "11",
    limitPrice: "11.0055",
    kind: "stop_loss_order",
    clientOrderId: stableStopClientId("current", 27, 1),
  });
  assert.equal(stop.reduce_only, "true");
  assert.equal(stop.side, "buy");
  assert.equal(stop.stop_order_type, "stop_loss_order");
  assert.equal(stop.time_in_force, "gtc");
  assert.ok(String(stop.client_order_id).length <= 32);
  const missing = readRiskPolicy({});
  assert.equal(missing.ok, false);
  if (missing.ok) return;
  assert.equal(missing.reasons.some((reason: string) => reason.includes("500")), false);
  assert.equal(missing.reasons.some((reason: string) => reason.includes("SHORTLINE_DAILY_LOSS_INR")), true);
});
