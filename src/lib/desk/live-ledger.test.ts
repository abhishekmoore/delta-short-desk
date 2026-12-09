import assert from "node:assert/strict";
import { test } from "node:test";
import { LOSS_GUARD_UNAVAILABLE, classifyLedger, ledgerClass, parseTransactionPage } from "./live/ledger.ts";
import { TRIAL_LOSS_CAP_INR, measureDailyLoss } from "./live/size.ts";

const empty = { complete: true as const, tradingInr: 0, externalInr: 0, signedSumInr: 0 };

function tied(tradingInr: number, externalInr = 0) {
  return { complete: true as const, tradingInr, externalInr, signedSumInr: tradingInr + externalInr };
}

test("published cashflow is trading loss and a deposit is external, not unknown", () => {
  assert.equal(ledgerClass("cashflow"), "trading");
  assert.equal(ledgerClass("deposit"), "external");
  assert.equal(ledgerClass("commission"), "trading");
  assert.equal(ledgerClass("funding"), "trading");
  assert.equal(ledgerClass("made_up"), "unknown");
  const rows = classifyLedger([
    { transactionType: "cashflow", amountInr: -200 },
    { transactionType: "commission", amountInr: -1 },
    { transactionType: "deposit", amountInr: 1000 },
  ]);
  assert.equal(rows.complete, true);
  if (!rows.complete) return;
  assert.equal(rows.tradingInr, -201);
  assert.equal(rows.externalInr, 1000);
  assert.equal(rows.signedSumInr, 799);
});

test("an unknown transaction type is not dropped and is not treated as zero", () => {
  const unknown = classifyLedger([
    { transactionType: "cashflow", amountInr: -10 },
    { transactionType: "not_in_swagger", amountInr: -500 },
  ]);
  assert.equal(unknown.complete, false);
  if (unknown.complete) return;
  assert.match(unknown.reason, /Unknown wallet transaction type/);
  assert.match(unknown.reason, /not ignored/);
  assert.match(unknown.reason, new RegExp(LOSS_GUARD_UNAVAILABLE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const blank = classifyLedger([{ transactionType: "", amountInr: 1 }]);
  assert.equal(blank.complete, false);
  const badAmount = classifyLedger([{ transactionType: "cashflow", amountInr: Number.NaN }]);
  assert.equal(badAmount.complete, false);
});

test("transaction pages reject a bad envelope and stop on an empty cursor", () => {
  assert.equal(parseTransactionPage(null).ok, false);
  assert.equal(parseTransactionPage({ success: false, result: [] }).ok, false);
  assert.equal(parseTransactionPage({ success: true, result: [] }).ok, false);
  const page = parseTransactionPage({
    success: true,
    result: [{ transaction_type: "funding", amount: "-2.5" }],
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
    result: { result: [{ transaction_type: "settlement", amount: "3" }], meta: { after: null } },
  });
  assert.equal(nested.ok, true);
  const badRow = parseTransactionPage({ success: true, result: [{ amount: "1" }], meta: { after: null } });
  assert.equal(badRow.ok, false);
});

test("499, 500, and 501 use the trading ledger and do not add the wallet again", () => {
  assert.equal(TRIAL_LOSS_CAP_INR, 500);
  const under = measureDailyLoss({
    armedAvailableInr: 5_000_000,
    armedTotalInr: 5_000_000,
    currentTotalInr: 4_999_501,
    openPnlInr: 0,
    ledger: tied(-499),
  });
  const at = measureDailyLoss({
    armedAvailableInr: 5_000_000,
    armedTotalInr: 5_000_000,
    currentTotalInr: 4_999_500,
    openPnlInr: 0,
    ledger: tied(-500),
  });
  const over = measureDailyLoss({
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
    armedAvailableInr: 100_000,
    armedTotalInr: 250_000,
    currentTotalInr: 250_000,
    openPnlInr: -500,
    ledger: empty,
  });
  assert.equal(floating.measured && floating.breached && floating.lossInr === 500 && floating.source === "trading-ledger-plus-mark", true);
  const deposit = measureDailyLoss({
    armedAvailableInr: 100_000,
    armedTotalInr: 250_000,
    currentTotalInr: 251_000,
    openPnlInr: 0,
    ledger: tied(0, 1000),
  });
  assert.equal(deposit.measured && deposit.breached === false && deposit.lossInr === 0, true);
  const combined = measureDailyLoss({
    armedAvailableInr: 100_000,
    armedTotalInr: 250_000,
    currentTotalInr: 249_800,
    openPnlInr: -301,
    ledger: tied(-200),
  });
  assert.equal(combined.measured && combined.lossInr === 501 && combined.breached, true);
  const profitDoesNotNet = measureDailyLoss({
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
    armedAvailableInr: 100_000,
    armedTotalInr: 100_000,
    currentTotalInr: 99_000,
    openPnlInr: -10,
    ledger: empty,
  });
  assert.equal(unexplained.measured, false);
  if (!unexplained.measured) assert.match(unexplained.reason, /does not match the ledger/);
  const lowerBound = measureDailyLoss({
    armedAvailableInr: 100_000,
    armedTotalInr: 100_000,
    currentTotalInr: 100_000,
    openPnlInr: -680,
    ledger: { complete: false, reason: `Wallet transaction history could not be read. ${LOSS_GUARD_UNAVAILABLE}` },
  });
  assert.equal(lowerBound.measured && lowerBound.source === "open-mark" && lowerBound.lossInr === 680 && lowerBound.breached, true);
  const missingMark = measureDailyLoss({
    armedAvailableInr: 100_000,
    armedTotalInr: 100_000,
    currentTotalInr: 100_000,
    openPnlInr: null,
    ledger: empty,
  });
  assert.equal(missingMark.measured, false);
  if (!missingMark.measured) assert.match(missingMark.reason, /mark-to-market/);
});
