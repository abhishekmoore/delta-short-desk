import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  LIVE_RISK_KEYS,
  countConsecutiveLosingCloses,
  feeAndFundingUsable,
  positionPnlUsable,
  readRiskPolicy,
} from "./risk-policy.ts";
import { liveRiskSnapshot } from "./size.ts";

const complete = Object.fromEntries(LIVE_RISK_KEYS.map((key) => [key, "1"])) as Record<string, string>;
complete.SHORTLINE_DAILY_LOSS_INR = "250";
complete.SHORTLINE_PER_TRADE_RISK_FRAC = "0.012";
complete.SHORTLINE_MAX_DRAWDOWN_FRAC = "0.12";
complete.SHORTLINE_MARGIN_FRACTION = "0.05";
complete.SHORTLINE_RESERVE_FRACTION = "0.2";
complete.SHORTLINE_MAX_LIVE_POSITIONS = "1";
complete.SHORTLINE_MAX_CONSECUTIVE_LOSSES = "3";
complete.SHORTLINE_LEVERAGE_CAP = "2";
complete.SHORTLINE_OUTAGE_LEVERAGE_CAP = "2";
complete.SHORTLINE_INR_PER_USD = "85";
complete.SHORTLINE_OPEN_MARK_ALERT_FRAC = "0.03";

test("a missing risk policy names every key and does not invent a loss cap", () => {
  const missing = readRiskPolicy({});
  assert.equal(missing.ok, false);
  if (missing.ok) return;
  for (const key of LIVE_RISK_KEYS) {
    assert.match(missing.reasons.join("\n"), new RegExp(key));
  }
  assert.match(missing.reasons.join("\n"), /No default was applied/);
  assert.equal(missing.reasons.some((reason) => reason.includes("500")), false);
  const snapshot = liveRiskSnapshot({ availableInr: 100_000, totalInr: 100_000, policy: null });
  assert.equal("error" in snapshot, true);
});

test("a value above a hard ceiling is refused and is not clamped", () => {
  const high = readRiskPolicy({ ...complete, SHORTLINE_LEVERAGE_CAP: "6" });
  assert.equal(high.ok, false);
  if (high.ok) return;
  assert.match(high.reasons.join("\n"), /was refused/);
  const margin = readRiskPolicy({ ...complete, SHORTLINE_MARGIN_FRACTION: "0.5" });
  assert.equal(margin.ok, false);
  if (margin.ok) return;
  assert.match(margin.reasons.join("\n"), /was not clamped/);
  const reserve = readRiskPolicy({ ...complete, SHORTLINE_RESERVE_FRACTION: "0.1" });
  assert.equal(reserve.ok, false);
  if (reserve.ok) return;
  assert.match(reserve.reasons.join("\n"), /smaller reserve was refused/);
  const fx = readRiskPolicy({ ...complete, SHORTLINE_INR_PER_USD: "1001" });
  assert.equal(fx.ok, false);
});

test("a complete policy at the ceilings is accepted and does not enable live entries", () => {
  const read = readRiskPolicy(complete);
  assert.equal(read.ok, true);
  if (!read.ok) return;
  assert.equal(read.policy.dailyLossInr, 250);
  assert.equal(read.policy.leverageCap, 2);
  assert.equal(read.policy.inrPerUsd, 85);
  const outage = readRiskPolicy({ ...complete, SHORTLINE_OUTAGE_LEVERAGE_CAP: "3", SHORTLINE_LEVERAGE_CAP: "2" });
  assert.equal(outage.ok, false);
});

test("position pnl is never usable, and fees and funding must be finite fractions", () => {
  assert.equal(positionPnlUsable().usable, false);
  assert.equal(feeAndFundingUsable(0.0005, 0).ok, true);
  assert.equal(feeAndFundingUsable(0.06, 0).ok, false);
  assert.equal(feeAndFundingUsable(0.0005, Number.NaN).ok, false);
});

test("consecutive losses count newest-first deltas and fail closed on a null amount", () => {
  assert.deepEqual(countConsecutiveLosingCloses([]), { known: true, streak: 0 });
  assert.deepEqual(countConsecutiveLosingCloses([{ walletLossInr: 40 }, { walletLossInr: 10 }, { walletLossInr: 0 }]), {
    known: true,
    streak: 2,
  });
  assert.deepEqual(countConsecutiveLosingCloses([{ walletLossInr: 10 }, { walletLossInr: 40 }]), { known: true, streak: 0 });
  const unknown = countConsecutiveLosingCloses([{ walletLossInr: 10 }, { walletLossInr: null }]);
  assert.equal(unknown.known, false);
});

test("the live execution path has no hardcoded 500 loss threshold", () => {
  const files = [
    "src/lib/desk/live/accounting.ts",
    "src/lib/desk/live/size.ts",
    "src/lib/desk/live/session.ts",
    "src/lib/desk/live/pass.ts",
    "src/lib/desk/live/outage.ts",
    "src/lib/desk/live/risk-policy.ts",
    "src/lib/desk/live/ledger.ts",
    "src/lib/desk/live/control.ts",
    "src/lib/desk/live/wallet.ts",
    "src/lib/desk/live/persist.ts",
    "src/lib/desk/live/probe.ts",
  ];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    assert.equal(text.includes("TRIAL_LOSS_CAP_INR"), false, file);
    assert.equal(text.includes("₹500"), false, file);
    assert.equal(text.includes("fixed 500"), false, file);
    assert.equal(/\?\?\s*500\b/.test(text), false, file);
    assert.equal(/\|\|\s*500\b/.test(text), false, file);
    assert.equal(/\b500\b/.test(text), false, file);
    assert.equal(text.includes('from "./fx.ts"'), false, file);
  }
});
