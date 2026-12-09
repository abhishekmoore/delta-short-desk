import assert from "node:assert/strict";
import { test } from "node:test";
import { LOSS_GUARD_UNAVAILABLE, classifyLedger, ledgerClass, parseTransactionPage } from "./live/ledger.ts";
import { measureDailyLoss } from "./live/size.ts";

const inr = { asset: "INR" as const, assetId: null };
const row = (
  transactionType: string,
  amountInr: number,
  assetSymbol: string | null = "INR",
  assetId: number | null = null,
) => ({ transactionType, amountInr, assetSymbol, assetId });

const empty = { complete: true as const, tradingInr: 0, externalInr: 0, signedSumInr: 0 };

function tied(tradingInr: number, externalInr = 0) {
  return { complete: true as const, tradingInr, externalInr, signedSumInr: tradingInr + externalInr };
}

test("generic cashflow and revert are not counted as trading loss", () => {
  assert.equal(ledgerClass("cashflow"), "ambiguous");
  assert.equal(ledgerClass("revert"), "ambiguous");
  assert.equal(ledgerClass("deposit"), "external");
  assert.equal(ledgerClass("commission"), "trading");
  assert.equal(ledgerClass("funding"), "trading");
  assert.equal(ledgerClass("settlement"), "trading");
  assert.equal(ledgerClass("made_up"), "unknown");
  const generic = classifyLedger([
    row("commission", -1),
    row("cashflow", -200),
  ], inr);
  assert.equal(generic.complete, false);
  if (generic.complete) return;
  assert.match(generic.reason, /cashflow/);
  assert.match(generic.reason, /not counted and not ignored/);
  const reversed = classifyLedger([row("revert", 5)], inr);
  assert.equal(reversed.complete, false);
  const named = classifyLedger([
    row("settlement", -200),
    row("commission", -1),
    row("funding", -4),
    row("deposit", 1000),
  ], inr);
  assert.equal(named.complete, true);
  if (!named.complete) return;
  assert.equal(named.tradingInr, -205);
  assert.equal(named.externalInr, 1000);
  assert.equal(named.signedSumInr, 795);
});

test("an unknown transaction type is not dropped and is not treated as zero", () => {
  const unknown = classifyLedger([
    row("commission", -10),
    row("not_in_swagger", -500),
  ], inr);
  assert.equal(unknown.complete, false);
  if (unknown.complete) return;
  assert.match(unknown.reason, /Unknown wallet transaction type/);
  assert.match(unknown.reason, /not ignored/);
  assert.match(unknown.reason, new RegExp(LOSS_GUARD_UNAVAILABLE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const blank = classifyLedger([row("", 1)], inr);
  assert.equal(blank.complete, false);
  const badAmount = classifyLedger([row("commission", Number.NaN)], inr);
  assert.equal(badAmount.complete, false);
});

test("transaction pages reject a bad envelope and stop on an empty cursor", () => {
  assert.equal(parseTransactionPage(null).ok, false);
  assert.equal(parseTransactionPage({ success: false, result: [] }).ok, false);
  assert.equal(parseTransactionPage({ success: true, result: [] }).ok, false);
  const page = parseTransactionPage({
    success: true,
    result: [{ transaction_type: "funding", amount: "-2.5", asset_symbol: "INR" }],
    meta: { after: "cursor-1" },
  });
  assert.equal(page.ok, true);
  if (!page.ok) return;
  assert.equal(page.after, "cursor-1");
  assert.equal(page.rows[0]?.amountInr, -2.5);
  const done = parseTransactionPage({ success: true, result: [], meta: { after: "" } });
  assert.equal(done.ok, true);
  if (done.ok) assert.equal(done.after, null);
  const nested = parseTransactionPage({
    success: true,
    result: { result: [{ transaction_type: "settlement", amount: "3", asset_symbol: "inr" }], meta: { after: null } },
  });
  assert.equal(nested.ok, true);
  if (nested.ok) assert.equal(nested.rows[0]?.assetSymbol, "INR");
  const badRow = parseTransactionPage({ success: true, result: [{ amount: "1" }], meta: { after: null } });
  assert.equal(badRow.ok, false);
  const numericSymbol = parseTransactionPage({
    success: true,
    result: [{ transaction_type: "commission", amount: "-1", asset_symbol: 14 }],
    meta: { after: null },
  });
  assert.equal(numericSymbol.ok, false);
  if (!numericSymbol.ok) assert.match(numericSymbol.reason, /did not name a currency/);
});

test("a foreign asset, a USD wallet, or a missing asset does not count as INR loss", () => {
  const foreign = classifyLedger([row("settlement", -600, "USD")], inr);
  assert.equal(foreign.complete, false);
  if (foreign.complete) return;
  assert.match(foreign.reason, /not the selected INR wallet/);
  const unnamed = classifyLedger([row("settlement", -600, null, null)], inr);
  assert.equal(unnamed.complete, false);
  const byId = classifyLedger([row("settlement", -200, null, 14)], { asset: "INR", assetId: 14 });
  assert.equal(byId.complete, true);
  if (!byId.complete) return;
  assert.equal(byId.tradingInr, -200);
  const usdWallet = classifyLedger([], { asset: "USD", assetId: 1 });
  assert.equal(usdWallet.complete, false);
  if (usdWallet.complete) return;
  assert.match(usdWallet.reason, /not converted into INR/);
});

test("499, 500, and 501 use the configured daily loss and do not add the wallet again", () => {
  const under = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 5_000_000,
    armedTotalInr: 5_000_000,
    currentTotalInr: 4_999_501,
    openPnlInr: 0,
    ledger: tied(-499),
  });
  const at = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 5_000_000,
    armedTotalInr: 5_000_000,
    currentTotalInr: 4_999_500,
    openPnlInr: 0,
    ledger: tied(-500),
  });
  const over = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 100_000,
    armedTotalInr: 100_000,
    currentTotalInr: 99_499,
    openPnlInr: 0,
    ledger: tied(-501),
  });
  assert.equal(under.measured && under.lossInr === 499 && under.breached === false && under.source === "trading-ledger-plus-mark", true);
  assert.equal(at.measured && at.lossInr === 500 && at.breached === true, true);
  assert.equal(over.measured && over.lossInr === 501 && over.breached === true, true);
});

test("open mark loss is added once, and a matching deposit is not a trading loss", () => {
  const floating = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 100_000,
    armedTotalInr: 250_000,
    currentTotalInr: 250_000,
    openPnlInr: -500,
    ledger: empty,
  });
  assert.equal(floating.measured && floating.breached && floating.lossInr === 500 && floating.source === "trading-ledger-plus-mark", true);
  const deposit = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 100_000,
    armedTotalInr: 250_000,
    currentTotalInr: 251_000,
    openPnlInr: 0,
    ledger: tied(0, 1000),
  });
  assert.equal(deposit.measured && deposit.breached === false && deposit.lossInr === 0, true);
  const combined = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 100_000,
    armedTotalInr: 250_000,
    currentTotalInr: 249_800,
    openPnlInr: -301,
    ledger: tied(-200),
  });
  assert.equal(combined.measured && combined.lossInr === 501 && combined.breached, true);
  const profitDoesNotNet = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 100_000,
    armedTotalInr: 250_000,
    currentTotalInr: 250_100,
    openPnlInr: -500,
    ledger: tied(100),
  });
  assert.equal(profitDoesNotNet.measured && profitDoesNotNet.lossInr === 500, true);
});

test("an unexplained balance move is unavailable unless open mark loss alone reaches 500", () => {
  const unexplained = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 100_000,
    armedTotalInr: 100_000,
    currentTotalInr: 99_000,
    openPnlInr: -10,
    ledger: empty,
  });
  assert.equal(unexplained.measured, false);
  if (!unexplained.measured) assert.match(unexplained.reason, /does not match the ledger/);
  const lowerBound = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 100_000,
    armedTotalInr: 100_000,
    currentTotalInr: 100_000,
    openPnlInr: -680,
    ledger: { complete: false, reason: `Wallet transaction history could not be read. ${LOSS_GUARD_UNAVAILABLE}` },
  });
  assert.equal(lowerBound.measured && lowerBound.source === "open-mark" && lowerBound.lossInr === 680 && lowerBound.breached, true);
  const missingMark = measureDailyLoss({
    dailyLossInr: 500,
    drawdownLossInr: 10_000_000,
    armedAvailableInr: 100_000,
    armedTotalInr: 100_000,
    currentTotalInr: 100_000,
    openPnlInr: null,
    ledger: empty,
  });
  assert.equal(missingMark.measured, false);
  if (!missingMark.measured) assert.match(missingMark.reason, /mark-to-market/);
});
