import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, lstat, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { whenLiveLockIdle, withLiveLock } from "./live/lock.ts";
import { stableStopClientId } from "./live/orders.ts";
import { testingRiskPolicy } from "./live/testing-policy.ts";
import {
  ENTRY_OUTCOME_UNKNOWN,
  FLATTEN_OUTCOME_UNKNOWN,
  KILL_BOOK_UNREADABLE,
  KILL_ENTRY_UNKNOWN,
  KILL_FLATTEN_UNKNOWN,
  STOP_OUTCOME_UNKNOWN,
  applyTrial,
  bindConfirmedShort,
  markConfirmedFlat,
  parseManagementToken,
  parseStopIntent,
  stopIntentBinds,
  type ManagementToken,
  type StopIntent,
} from "./live/token.ts";
import { classifyClientLookup, decideManagement, type PositionView } from "./live/outage-policy.ts";
import { runOutageManagement } from "./live/outage.ts";
import { gateOutagePost, currentLeaseEpoch, noteLeaseEpoch } from "./live/authority.ts";
import { armLiveTrial, killLiveTrial, returnToPaper, type LivePanel } from "./live/control.ts";
import { ARM_PHRASE, KILL_PHRASE, PAPER_PHRASE, TRIAL_MS, type TrialRow } from "./live/gate.ts";
import { runLiveSession, type LiveCall, type LiveIntent } from "./live/session.ts";
import {
  acquireManagementAuthority,
  managementAuthorityRevoked,
  readManagementToken,
  releaseManagementAuthority,
  stateDirFromEnv,
  writeManagementToken,
} from "./live/token-store.ts";

const NOW = Date.parse("2026-12-08T08:00:00.000Z");

function token(patch: Partial<ManagementToken> = {}): ManagementToken {
  const base: ManagementToken = {
    schemaVersion: 1,
    trialId: "current",
    armedAt: NOW - 86_400_000,
    expiresAt: NOW - 60_000,
    killedAt: null,
    releasedAt: null,
    armedAvailableInr: 100_000,
    armedTotalInr: 250_000,
    lastSuccessfulDbReadAt: NOW - 86_400_000,
    leaseOwner: "host-1",
    leaseEpoch: 3,
    productId: 27,
    productSymbol: "BTCUSD",
    shortGeneration: 1,
    confirmedShortSize: -4,
    confirmedAt: NOW - 3_600_000,
    flatAt: null,
    openedByClientOrderId: "slentry-open",
    stopIntent: null,
    inflight: null,
    mode: "manage",
  };
  return { ...base, ...patch };
}

function boundStop(row: ManagementToken, patch: Partial<StopIntent> = {}): StopIntent {
  return {
    trialId: row.trialId,
    productId: row.productId ?? 27,
    productSymbol: row.productSymbol ?? "BTCUSD",
    shortGeneration: row.shortGeneration,
    stopPriceUsd: 11,
    source: "entry-intent",
    entryClientOrderId: row.openedByClientOrderId,
    coveringClientOrderId: null,
    intentAt: NOW - 3_600_000,
    boundConfirmedAt: row.confirmedAt ?? NOW,
    boundSize: -4,
    ...patch,
  };
}

const short = { kind: "short", productId: 27, symbol: "BTCUSD", size: -2, isolated: true } as const;

function decision(patch: Partial<Parameters<typeof decideManagement>[0]> = {}) {
  const row = patch.token === undefined ? token() : patch.token;
  return decideManagement({
    token: row,
    lockOk: true,
    integrityOk: true,
    readOnlyCycle: false,
    position: short,
    orders: "readable",
    covering: false,
    lookup: null,
    now: NOW,
    ...patch,
  });
}

test("stop intent binds only the same confirmed short and never authorizes an entry", () => {
  const row = token();
  const intent = boundStop(row);
  assert.equal(stopIntentBinds(row, intent, { productId: 27, symbol: "BTCUSD", size: -2 }, NOW), true);
  assert.equal(stopIntentBinds(row, boundStop(row, { productId: 99 }), { productId: 27, symbol: "BTCUSD", size: -2 }, NOW), false);
  assert.equal(stopIntentBinds(row, boundStop(row, { trialId: "other" }), { productId: 27, symbol: "BTCUSD", size: -2 }, NOW), false);
  assert.equal(stopIntentBinds(token({ shortGeneration: 2 }), intent, { productId: 27, symbol: "BTCUSD", size: -2 }, NOW), false);
  assert.equal(parseManagementToken({ ...row, apiKey: "nope" }), null);
  assert.equal(parseManagementToken({ ...row, entriesAllowed: true }), null);
  const kept = applyTrial(
    row,
    {
      id: row.trialId,
      armedAt: row.armedAt,
      expiresAt: row.expiresAt,
      killedAt: NOW,
      releasedAt: row.releasedAt,
      armedAvailableInr: row.armedAvailableInr,
      armedTotalInr: row.armedTotalInr,
    },
    NOW,
    "host-1",
    3,
  );
  assert.equal(kept.killedAt, NOW);
  assert.equal(kept.inflight, null);
  assert.equal(kept.mode, "manage");
});

test("unresolved entry inflight blocks every post and NOT_FOUND does not clear it", () => {
  const row = token({
    killedAt: NOW,
    inflight: {
      role: "entry",
      clientOrderId: "slentry1",
      trialId: "current",
      productId: 27,
      productSymbol: "BTCUSD",
      attempt: 0,
      sentAt: NOW,
      shortGeneration: 1,
      stopPriceUsd: 11,
    },
  });
  const missing = decision({ token: row, lookup: "not-found" });
  assert.equal(missing.clearInflight, false);
  assert.equal(missing.post, "none");
  assert.equal(missing.entryAuthorized, false);
  assert.equal(missing.phrase, KILL_ENTRY_UNKNOWN);
  const unknown = decision({ token: { ...row, killedAt: null }, lookup: "unavailable" });
  assert.equal(unknown.phrase, ENTRY_OUTCOME_UNKNOWN);
  assert.equal(unknown.post, "none");
  const found = decision({ token: { ...row, killedAt: null }, lookup: "found-terminal" });
  assert.equal(found.clearInflight, true);
  assert.equal(found.post, "none");
  assert.match(found.phrase ?? "", /No stop or entry/);
  const expected = { clientOrderId: "slentry1", productId: 27, role: "entry" as const };
  const strictClosed = {
    id: 1,
    product_id: 27,
    client_order_id: "slentry1",
    side: "sell",
    state: "closed",
    size: 2,
    reduce_only: false,
    stop_order_type: null,
  };
  assert.equal(classifyClientLookup(null, expected), "unavailable");
  assert.equal(classifyClientLookup({ result: null }, expected), "unavailable");
  assert.equal(classifyClientLookup({ success: true, result: null }, expected), "unavailable");
  assert.equal(classifyClientLookup({ success: false, result: { empty: true }, error: { code: "not_found" } }, expected), "unavailable");
  assert.equal(classifyClientLookup({ success: true }, expected), "unavailable");
  assert.equal(classifyClientLookup({ success: true, result: { client_order_id: "slentry1", state: "closed" } }, expected), "unavailable");
  assert.equal(classifyClientLookup({ success: true, result: { ...strictClosed, client_order_id: "other" } }, expected), "unavailable");
  assert.equal(classifyClientLookup({ success: true, result: { ...strictClosed, product_id: 99 } }, expected), "unavailable");
  assert.equal(
    classifyClientLookup(
      { success: true, result: { ...strictClosed, side: "buy", reduce_only: true, stop_order_type: "stop_loss_order" } },
      expected,
    ),
    "unavailable",
  );
  assert.equal(classifyClientLookup({ success: true, result: strictClosed }, expected), "found-terminal");
  const explicit = { success: true, result: { empty: true }, error: { code: "not_found" } };
  assert.equal(classifyClientLookup(explicit, expected), "not-found");
  const explicitDecision = decision({ token: row, lookup: "not-found" });
  assert.equal(explicitDecision.clearInflight, false);
  assert.equal(explicitDecision.post, "none");
  assert.equal(explicitDecision.entryAuthorized, false);
});

test("stop and flatten inflight are not retried, and a visible cover or a flat read can clear them", () => {
  const stop = token({
    inflight: {
      role: "stop",
      clientOrderId: "sls1",
      trialId: "current",
      productId: 27,
      productSymbol: "BTCUSD",
      attempt: 0,
      sentAt: NOW,
      shortGeneration: 1,
    },
  });
  const missed = decision({ token: stop, lookup: "not-found", covering: false });
  assert.equal(missed.clearInflight, false);
  assert.equal(missed.post, "none");
  assert.equal(missed.phrase, STOP_OUTCOME_UNKNOWN);
  const covered = decision({ token: stop, covering: true });
  assert.equal(covered.clearInflight, true);
  assert.equal(covered.post, "none");
  const flatInflight = token({
    inflight: {
      role: "flat",
      clientOrderId: "slf1",
      trialId: "current",
      productId: 27,
      productSymbol: "BTCUSD",
      attempt: 1,
      sentAt: NOW,
      shortGeneration: 1,
    },
  });
  const notFlat = decision({ token: flatInflight, lookup: "not-found" });
  assert.equal(notFlat.phrase, FLATTEN_OUTCOME_UNKNOWN);
  assert.equal(notFlat.clearInflight, false);
  const killedFlat = decision({ token: { ...flatInflight, killedAt: NOW }, lookup: "not-found" });
  assert.equal(killedFlat.phrase, KILL_FLATTEN_UNKNOWN);
  const flat = decision({ token: flatInflight, position: { kind: "flat" }, lookup: "not-found" });
  assert.equal(flat.clearInflight, true);
  assert.equal(flat.post, "none");
});

test("a missing, expired, or mismatched stop never flattens, and a fresh short still restores", () => {
  const row = token({ stopIntent: boundStop(token()) });
  const restore = decision({ token: row });
  assert.equal(restore.post, "stop");
  assert.equal(restore.entryAuthorized, false);
  const stale = decision({ token: { ...row, lastSuccessfulDbReadAt: NOW - 7 * 86_400_000, expiresAt: NOW - 86_400_000 } });
  assert.equal(stale.post, "stop");
  const missing = decision({ token: token({ stopIntent: null }) });
  assert.equal(missing.post, "none");
  assert.match(missing.phrase ?? "", /NO VALID STOP INTENT/);
  const other = decision({
    token: token({ stopIntent: boundStop(token(), { productId: 99, productSymbol: "ETHUSD" }) }),
  });
  assert.equal(other.post, "none");
  const long = decision({ position: { kind: "long", productId: 27, symbol: "BTCUSD" } });
  assert.equal(long.post, "none");
  assert.match(long.phrase ?? "", /NOT A SINGLE SHORT/);
  const second = decision({
    position: { kind: "short", productId: 99, symbol: "ETHUSD", size: -1, isolated: true },
  });
  assert.match(second.phrase ?? "", /DOES NOT MATCH/);
  const unknown: PositionView = { kind: "unknown" };
  const hidden = decision({ position: unknown });
  assert.equal(hidden.post, "none");
  assert.match(hidden.phrase ?? "", /Not treated as flat/);
  const flatBook = decision({ position: { kind: "flat" }, token: row });
  assert.equal(flatBook.post, "none");
  assert.equal(flatBook.entryAuthorized, false);
  const readonly = decision({ token: row, readOnlyCycle: true });
  assert.equal(readonly.post, "none");
  assert.match(readonly.phrase ?? "", /READ ONLY/);
  const killed = decision({ token: { ...row, killedAt: NOW }, orders: "unknown", covering: null });
  assert.equal(killed.phrase, KILL_BOOK_UNREADABLE);
  assert.equal(killed.post, "none");
});

test("a confirmed flat starts a new short generation and drops the previous stop", () => {
  const open = token({ stopIntent: boundStop(token()) });
  const sized = bindConfirmedShort(
    open,
    { productId: 27, symbol: "BTCUSD", size: -2 },
    NOW,
    { source: "entry-intent", stopPriceUsd: 99, entryClientOrderId: "new-entry" },
  );
  assert.equal(sized.shortGeneration, 1);
  assert.equal(sized.stopIntent?.stopPriceUsd, 11);
  assert.equal(sized.confirmedShortSize, -2);
  assert.equal(sized.openedByClientOrderId, "slentry-open");

  const flat = markConfirmedFlat(open, NOW);
  assert.equal(flat.shortGeneration, 1);
  assert.equal(flat.flatAt, NOW);
  assert.equal(flat.stopIntent, null);
  assert.equal(flat.confirmedShortSize, null);
  assert.equal(flat.openedByClientOrderId, null);
  const again = markConfirmedFlat(flat, NOW + 1);
  assert.equal(again, flat);

  const reopened = bindConfirmedShort(flat, { productId: 27, symbol: "BTCUSD", size: -1 }, NOW + 1_000, null);
  assert.equal(reopened.shortGeneration, 2);
  assert.equal(reopened.productId, 27);
  assert.equal(reopened.stopIntent, null);
  assert.equal(reopened.flatAt, null);

  const moved = bindConfirmedShort(open, { productId: 99, symbol: "ETHUSD", size: -1 }, NOW, null);
  assert.equal(moved.shortGeneration, 2);
  assert.equal(moved.stopIntent, null);
  assert.equal(moved.productSymbol, "ETHUSD");

  const unknown = decision({ token: open, position: { kind: "unknown" } });
  assert.equal(unknown.bindShort, false);
  assert.equal(unknown.post, "none");
  assert.equal(open.shortGeneration, 1);
  assert.equal(open.stopIntent?.stopPriceUsd, 11);
  assert.equal(open.flatAt, null);
});

test("stop provenance is source-specific and a rejected intent does not flatten", () => {
  const row = token();
  const fresh = { productId: 27, symbol: "BTCUSD", size: -2 };
  const entry = boundStop(row);
  assert.equal(stopIntentBinds(row, entry, fresh, NOW), true);
  assert.equal(decision({ token: { ...row, stopIntent: entry } }).post, "stop");

  const previousGeneration = token({ shortGeneration: 2, stopIntent: entry });
  assert.equal(stopIntentBinds(previousGeneration, entry, fresh, NOW), false);
  const rejected = decision({ token: previousGeneration });
  assert.equal(rejected.post, "none");
  assert.match(rejected.phrase ?? "", /NO VALID STOP INTENT/);

  const book = boundStop(row, { source: "book-confirmed", entryClientOrderId: null, coveringClientOrderId: "cover-1" });
  assert.equal(stopIntentBinds(row, book, fresh, NOW), true);
  assert.equal(parseStopIntent({ ...book, coveringClientOrderId: null }), null);
  assert.equal(parseStopIntent({ ...book, entryClientOrderId: "slentry-open" }), null);
  assert.equal(stopIntentBinds(row, { ...entry, entryClientOrderId: "other" }, fresh, NOW), false);
  assert.equal(stopIntentBinds(row, { ...entry, productSymbol: "ETHUSD" }, fresh, NOW), false);
  assert.equal(stopIntentBinds(row, { ...entry, trialId: "other" }, fresh, NOW), false);
  assert.equal(stopIntentBinds(row, { ...entry, intentAt: NOW + 120_000 }, fresh, NOW), false);
  assert.equal(decision({ token: token({ stopIntent: null }) }).post, "none");

  const flat = markConfirmedFlat({ ...row, stopIntent: entry }, NOW);
  const adopted = bindConfirmedShort(flat, { productId: 27, symbol: "BTCUSD", size: -1 }, NOW + 5, {
    source: "entry-intent",
    stopPriceUsd: 12,
    entryClientOrderId: "entry-b",
  });
  assert.equal(adopted.shortGeneration, 2);
  assert.equal(adopted.openedByClientOrderId, "entry-b");
  assert.equal(adopted.stopIntent?.stopPriceUsd, 12);
  assert.equal(adopted.stopIntent?.shortGeneration, 2);
  assert.notEqual(adopted.stopIntent?.stopPriceUsd, 11);
});

test("a stable stop id does not change every minute", () => {
  const first = stableStopClientId("current", 27, 1);
  assert.equal(first, stableStopClientId("current", 27, 1));
  assert.notEqual(first, stableStopClientId("current", 27, 2));
  assert.ok(first.length <= 32);
  assert.ok(first.startsWith("sls"));
});

function intent(patch: Partial<LiveIntent> = {}): LiveIntent {
  return {
    apiBase: "https://api.india.delta.exchange",
    now: NOW,
    cycleBucket: 1,
    trialId: "current",
    armedAt: NOW - 60_000,
    entriesAllowed: false,
    kill: false,
    armedAvailableInr: 100_000,
    armedTotalInr: 250_000,
    heldSymbol: "BTCUSD",
    heldStopUsd: 11,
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
    takeProfitUsd: null,
    contractValue: 1,
    initialMargin: 0.5,
    exchangeLeverageCap: 2,
    configuredLeverageCap: 2,
    feeRate: 0.0005,
    fundingRate: 0,
    slippageBps: 5,
    minQty: 1,
    maxQty: null,
    riskApproved: false,
    riskApprovedQty: 0,
    riskPolicy: testingRiskPolicy(500, 85),
    consecutiveLosingCloses: 0,
    ...patch,
  };
}

function ok(result: unknown) {
  return { success: true, result };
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
        if (input.path === "/v2/wallet/transactions") return { success: true, result: [], meta: { after: null, before: null } };
        if (input.path === "/v2/users/trading_preferences") return ok({ user_id: 42 });
        if (input.path === "/v2/sub_accounts") return ok([{ id: 42, margin_mode: "isolated", is_sub_account: false }]);
        if (input.path === "/v2/wallet/balances") {
          return ok([{ asset_symbol: "INR", available_balance: "100000", balance: "250000", user_id: 42 }]);
        }
        return ok(null);
      },
    },
  };
}

const shortRow = {
  product_id: 27,
  product_symbol: "BTCUSD",
  size: -2,
  margin_mode: "isolated",
  entry_price: "10",
  mark_price: "10",
  contract_value: "1",
};

test("entries and risk off still restore a stop from the fresh size and do not sell or change leverage", async () => {
  let stopSize = 0;
  const book = scripted((call) => {
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok(stopSize ? [{ id: 1, product_id: 27, client_order_id: stableStopClientId("current", 27, 4), stop_order_type: "stop_loss_order", stop_price: "11", stop_trigger_method: "mark_price", order_type: "limit_order", limit_price: "11.0055", reduce_only: "true", side: "buy", size: stopSize, state: "pending" }] : []);
    if (call.body?.stop_order_type === "stop_loss_order") {
      stopSize = Number(call.body.size);
      return ok({ id: 8 });
    }
    return undefined;
  });
  const report = await runLiveSession(
    book.exchange,
    intent({ shortGeneration: 4, entriesAllowed: false, riskApproved: false }),
  );
  assert.equal(report.status, "stop-restored", report.error ?? report.alert ?? "no report details");
  assert.equal(stopSize, 2);
  assert.equal(book.calls.some((call) => call.body?.side === "sell"), false);
  assert.equal(book.calls.some((call) => String(call.path).includes("leverage")), false);
  const stop = book.calls.find((call) => call.body?.stop_order_type === "stop_loss_order");
  assert.equal(stop?.body?.client_order_id, stableStopClientId("current", 27, 4));
});

test("a missing stop intent does not flatten when management says manual", async () => {
  const book = scripted((call) => {
    if (call.path === "/v2/positions/margined") return ok([shortRow]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([]);
    return undefined;
  });
  const report = await runLiveSession(
    book.exchange,
    intent({ stopUsd: null, heldStopUsd: null, onMissingStop: "manual" }),
  );
  assert.equal(report.status, "unprotected");
  assert.match(report.alert ?? "", /NO VALID STOP INTENT/);
  assert.equal(book.calls.some((call) => call.method === "POST"), false);
});

test("an unresolved entry allows the entry post and blocks the stop and any flatten in that cycle", async () => {
  let armed = false;
  const book = scripted((call) => {
    if (call.path === "/v2/positions/margined") return ok([]);
    if (call.path === "/v2/orders" && call.method === "GET") return ok([]);
    if (call.path.startsWith("/v2/orders/client_order_id/")) return ok(null);
    if (call.path.endsWith("/orders/leverage") && call.method === "GET") return ok({ leverage: "2" });
    if (call.path === "/v2/positions") return ok({ size: -2, product_id: 27, product_symbol: "BTCUSD", entry_price: "10" });
    if (call.body?.side === "sell") return ok({ id: 7, size: 2, unfilled_size: 0 });
    return undefined;
  });
  const report = await runLiveSession(
    book.exchange,
    intent({
      entriesAllowed: true,
      riskApproved: true,
      riskApprovedQty: 10_000,
      authorizePost: async (post) => {
        if (armed) return false;
        if (post.role !== "entry") return false;
        armed = true;
        return true;
      },
    }),
  );
  assert.equal(book.calls.filter((call) => call.body?.side === "sell").length, 1);
  assert.equal(book.calls.some((call) => call.body?.stop_order_type === "stop_loss_order"), false);
  assert.equal(book.calls.some((call) => call.body?.time_in_force === "ioc" && call.body?.side === "buy"), false);
  assert.notEqual(report.status, "protected");
  assert.equal(report.positionSize, -2);
});

test("shutdown waits until the live lock is idle", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let idle = false;
  const running = withLiveLock(async () => {
    await gate;
  });
  const waiting = whenLiveLockIdle().then(() => {
    idle = true;
  });
  await Promise.resolve();
  assert.equal(idle, false);
  release?.();
  await running;
  await waiting;
  assert.equal(idle, true);
});

async function tempState(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "shortline-state-"));
  await chmod(dir, 0o700);
  return dir;
}

test("the management lock is exclusive, atomic, and revoked when the inode is replaced", async () => {
  const dir = await tempState();
  const previous = process.env.SHORTLINE_STATE_DIR;
  process.env.SHORTLINE_STATE_DIR = dir;
  const held = spawn(process.execPath, ["--experimental-strip-types", path.resolve("scripts/shortline-lock-check.ts"), "hold", dir], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const heard = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("holder did not start")), 5000);
      held.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes("HELD")) {
          clearTimeout(timer);
          resolve(buf);
        }
      });
      held.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`holder exited ${code}`));
      });
    });
    assert.match(heard, /HELD/);
    const loser = spawn(process.execPath, ["--experimental-strip-types", path.resolve("scripts/shortline-lock-check.ts"), "busy", dir], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const loserCode = await new Promise<number | null>((resolve) => loser.once("exit", resolve));
    assert.equal(loserCode, 4);
  } finally {
    held.kill();
    await new Promise((resolve) => held.once("exit", resolve));
    if (previous == null) delete process.env.SHORTLINE_STATE_DIR;
    else process.env.SHORTLINE_STATE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }

  const owned = await tempState();
  process.env.SHORTLINE_STATE_DIR = owned;
  try {
    const first = await acquireManagementAuthority(owned);
    assert.equal(first.ok, true);
    const row = token({ stopIntent: boundStop(token()) });
    assert.equal(await writeManagementToken(owned, row), true);
    const lock = path.join(owned, "management-token.lock");
    const before = await lstat(lock);
    assert.equal(await writeManagementToken(owned, { ...row, killedAt: NOW }), true);
    const after = await lstat(lock);
    assert.equal(before.ino, after.ino);
    const names = await readdir(owned);
    assert.equal(names.some((name) => name.includes(".tmp.")), false);
    const read = await readManagementToken(owned);
    assert.equal(read?.killedAt, NOW);
    assert.equal(read?.stopIntent?.stopPriceUsd, 11);
    await writeManagementToken(owned, {
      ...row,
      inflight: {
        role: "entry",
        clientOrderId: "slentrycrash",
        trialId: "current",
        productId: 27,
        productSymbol: "BTCUSD",
        attempt: 0,
        sentAt: NOW,
        shortGeneration: 1,
      },
    });
    await releaseManagementAuthority();
    const restarted = await acquireManagementAuthority(owned);
    assert.equal(restarted.ok, true);
    const crashed = await readManagementToken(owned);
    assert.equal(crashed?.inflight?.clientOrderId, "slentrycrash");
    const unresolved = decideManagement({
      token: crashed,
      lockOk: true,
      integrityOk: true,
      readOnlyCycle: false,
      position: short,
      orders: "readable",
      covering: false,
      lookup: "not-found",
      now: NOW,
    });
    assert.equal(unresolved.clearInflight, false);
    assert.equal(unresolved.post, "none");
    assert.equal(await gateOutagePost({
      role: "entry",
      clientOrderId: "nope",
      productId: 27,
      productSymbol: "BTCUSD",
      attempt: 0,
      trialId: "current",
      shortGeneration: 1,
      databaseAvailable: false,
    }), false);
  } finally {
    await releaseManagementAuthority();
    delete process.env.SHORTLINE_STATE_DIR;
    await rm(owned, { recursive: true, force: true });
  }
});

test("an unsafe directory or a replaced lock does not resume management", async () => {
  const loose = await tempState();
  await chmod(loose, 0o777);
  const looseResult = await acquireManagementAuthority(loose);
  assert.equal(looseResult.ok, false);
  await rm(loose, { recursive: true, force: true });

  const real = await tempState();
  const link = await mkdtemp(path.join(tmpdir(), "shortline-link-"));
  const linked = path.join(link, "state");
  await symlink(real, linked);
  const linkResult = await acquireManagementAuthority(linked);
  assert.equal(linkResult.ok, false);
  await rm(link, { recursive: true, force: true });
  await rm(real, { recursive: true, force: true });

  const replaced = await tempState();
  const child = spawn(process.execPath, ["--experimental-strip-types", path.resolve("scripts/shortline-lock-check.ts"), "replace", replaced], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
  });
  const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
  assert.equal(code, 0);
  assert.match(output, /REVOKED/);
  assert.doesNotMatch(output, /REACQUIRED/);
  await rm(replaced, { recursive: true, force: true });
});

test("database outage refuses to invent a contract tick size for a missing stop", async () => {
  const dir = await tempState();
  const previous = process.env.SHORTLINE_STATE_DIR;
  process.env.SHORTLINE_STATE_DIR = dir;
  try {
    assert.equal((await acquireManagementAuthority(dir)).ok, true);
    const row = token({ stopIntent: boundStop(token()), confirmedShortSize: -4 });
    assert.equal(await writeManagementToken(dir, row), true);
    let stopSize = 0;
    const book = scripted((call) => {
      if (call.path === "/v2/positions/margined") return ok([shortRow]);
      if (call.body?.stop_order_type === "stop_loss_order") {
        stopSize = Number(call.body.size);
        return ok({ id: 8 });
      }
      if (call.path === "/v2/orders" && call.method === "GET") {
        return ok(stopSize ? [{ id: 1, product_id: 27, client_order_id: stableStopClientId("current", 27, 1), stop_order_type: "stop_loss_order", stop_price: "11", stop_trigger_method: "mark_price", order_type: "limit_order", limit_price: "11.0055", reduce_only: "true", side: "buy", size: stopSize, state: "open" }] : []);
      }
      return undefined;
    });
    const restored = await runOutageManagement({
      now: NOW,
      exchange: book.exchange,
      readOnly: false,
      databaseAvailable: false,
    });
    assert.equal(restored.posted, false, JSON.stringify(restored));
    assert.equal(restored.manual, true);
    assert.equal(stopSize, 0);
    assert.equal(book.calls.some((call) => call.method === "POST"), false);
    const saved = await readManagementToken(dir);
    assert.equal(saved?.inflight, null);

    const flatBook = scripted((call) => {
      if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return ok([]);
      return undefined;
    });
    await writeManagementToken(dir, token({ confirmedShortSize: null, stopIntent: null, productId: 27, productSymbol: "BTCUSD" }));
    const flat = await runOutageManagement({ now: NOW, exchange: flatBook.exchange, readOnly: false, databaseAvailable: false });
    assert.equal(flat.posted, false);
    assert.equal(flatBook.calls.some((call) => call.method === "POST"), false);

    await writeManagementToken(dir, token({ stopIntent: null }));
    const naked = scripted((call) => {
      if (call.path === "/v2/positions/margined") return ok([shortRow]);
      if (call.path === "/v2/orders") return ok([]);
      return undefined;
    });
    const manual = await runOutageManagement({ now: NOW, exchange: naked.exchange, readOnly: false, databaseAvailable: false });
    assert.equal(manual.posted, false);
    assert.match(manual.phrase ?? "", /NO VALID STOP INTENT/);
    assert.equal(naked.calls.some((call) => call.method === "POST"), false);

    const quiet = await runOutageManagement({ now: NOW, exchange: naked.exchange, readOnly: true, databaseAvailable: false });
    assert.match(quiet.phrase ?? "", /READ ONLY/);
    assert.equal(quiet.posted, false);

    const tracked = token({ shortGeneration: 3, stopIntent: boundStop(token({ shortGeneration: 3 })) });
    assert.equal(await writeManagementToken(dir, tracked), true);
    const unknownBook = scripted((call) => {
      if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return { success: false };
      return undefined;
    });
    const unknownRun = await runOutageManagement({
      now: NOW,
      exchange: unknownBook.exchange,
      readOnly: false,
      databaseAvailable: false,
    });
    assert.equal(unknownRun.posted, false);
    const afterUnknown = await readManagementToken(dir);
    assert.equal(afterUnknown?.shortGeneration, 3);
    assert.equal(afterUnknown?.flatAt, null);
    assert.equal(afterUnknown?.stopIntent?.stopPriceUsd, 11);

    const flatExchange = scripted((call) => {
      if (call.path === "/v2/positions/margined" || call.path === "/v2/orders") return ok([]);
      return undefined;
    });
    const closed = await runOutageManagement({
      now: NOW + 1_000,
      exchange: flatExchange.exchange,
      readOnly: false,
      databaseAvailable: false,
    });
    assert.equal(closed.posted, false);
    const flattened = await readManagementToken(dir);
    assert.equal(flattened?.shortGeneration, 3);
    assert.ok(flattened?.flatAt != null);
    assert.equal(flattened?.stopIntent, null);

    const reopenBook = scripted((call) => {
      if (call.path === "/v2/positions/margined") return ok([shortRow]);
      if (call.path === "/v2/orders") return ok([]);
      return undefined;
    });
    const reopenedRun = await runOutageManagement({
      now: NOW + 2_000,
      exchange: reopenBook.exchange,
      readOnly: false,
      databaseAvailable: false,
    });
    assert.equal(reopenedRun.posted, false);
    assert.equal(reopenBook.calls.some((call) => call.method === "POST"), false);
    const reopened = await readManagementToken(dir);
    assert.equal(reopened?.shortGeneration, 4);
    assert.equal(reopened?.productId, 27);
    assert.equal(reopened?.stopIntent, null);

    const cover = {
      id: 3,
      product_id: 27,
      client_order_id: "cover-1",
      side: "buy",
      state: "open",
      size: 4,
      reduce_only: true,
      stop_order_type: "stop_loss_order",
      stop_price: "11.5",
      stop_trigger_method: "mark_price",
      order_type: "limit_order",
      limit_price: "11.50575",
    };
    const coveredBook = scripted((call) => {
      if (call.path === "/v2/positions/margined") return ok([shortRow]);
      if (call.path === "/v2/orders") return ok([cover]);
      return undefined;
    });
    const adopted = await runOutageManagement({
      now: NOW + 3_000,
      exchange: coveredBook.exchange,
      readOnly: false,
      databaseAvailable: false,
    });
    assert.equal(adopted.posted, false);
    assert.equal(coveredBook.calls.some((call) => call.method === "POST"), false);
    const savedCover = await readManagementToken(dir);
    assert.equal(savedCover?.shortGeneration, 4);
    assert.equal(savedCover?.stopIntent?.source, "book-confirmed");
    assert.equal(savedCover?.stopIntent?.stopPriceUsd, 11.5);
    assert.equal(savedCover?.stopIntent?.coveringClientOrderId, "cover-1");

    assert.ok(reopened);
    await writeManagementToken(dir, { ...reopened, stopIntent: null });
    const second = { ...cover, id: 4, client_order_id: "cover-2", stop_price: "12" };
    const both = scripted((call) => {
      if (call.path === "/v2/positions/margined") return ok([shortRow]);
      if (call.path === "/v2/orders") return ok([cover, second]);
      return undefined;
    });
    const ambiguous = await runOutageManagement({
      now: NOW + 3_500,
      exchange: both.exchange,
      readOnly: false,
      databaseAvailable: false,
    });
    assert.equal(ambiguous.posted, false);
    assert.equal((await readManagementToken(dir))?.stopIntent, null);

    const unpriced = { ...cover, stop_price: null, client_order_id: "cover-3" };
    const unpricedBook = scripted((call) => {
      if (call.path === "/v2/positions/margined") return ok([shortRow]);
      if (call.path === "/v2/orders") return ok([unpriced]);
      return undefined;
    });
    const guessed = await runOutageManagement({
      now: NOW + 4_000,
      exchange: unpricedBook.exchange,
      readOnly: false,
      databaseAvailable: false,
    });
    assert.equal(guessed.posted, false);
    assert.equal((await readManagementToken(dir))?.stopIntent, null);
    assert.equal(stateDirFromEnv(), dir);
  } finally {
    await releaseManagementAuthority();
    if (previous == null) delete process.env.SHORTLINE_STATE_DIR;
    else process.env.SHORTLINE_STATE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("a lock with the wrong mode is refused and is not chmodded into compliance", async () => {
  const dir = await tempState();
  const lock = path.join(dir, "management-token.lock");
  await writeFile(lock, "");
  await chmod(lock, 0o644);
  try {
    const result = await acquireManagementAuthority(dir);
    assert.equal(result.ok, false);
    assert.equal((await lstat(lock)).mode & 0o777, 0o644);
    assert.equal(managementAuthorityRevoked(), false);
  } finally {
    await releaseManagementAuthority();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a token symlink or a world-readable token revokes management and is not repaired", async () => {
  const modeDir = await tempState();
  try {
    assert.equal((await acquireManagementAuthority(modeDir)).ok, true);
    const row = token({ stopIntent: boundStop(token()) });
    assert.equal(await writeManagementToken(modeDir, row), true);
    const tokenPath = path.join(modeDir, "management-token.json");
    assert.equal((await lstat(tokenPath)).mode & 0o777, 0o600);
    await chmod(tokenPath, 0o644);
    assert.equal(await readManagementToken(modeDir), null);
    assert.equal(managementAuthorityRevoked(), true);
    assert.equal((await lstat(tokenPath)).mode & 0o777, 0o644);
    assert.equal((await acquireManagementAuthority(modeDir)).ok, false);
  } finally {
    await releaseManagementAuthority();
    await rm(modeDir, { recursive: true, force: true });
  }

  const linkDir = await tempState();
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", path.resolve("scripts/shortline-lock-check.ts"), "token-symlink", linkDir],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
  });
  const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
  assert.equal(code, 0);
  assert.match(output, /UNREAD/);
  assert.match(output, /REVOKED/);
  assert.doesNotMatch(output, /REACQUIRED/);
  assert.equal((await lstat(path.join(linkDir, "management-token.json"))).isSymbolicLink(), true);
  await rm(linkDir, { recursive: true, force: true });
});

function defer() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function trialRow(patch: Partial<TrialRow> = {}): TrialRow {
  return {
    id: "current",
    armedAt: NOW - TRIAL_MS - 5_000,
    expiresAt: NOW - 1,
    killedAt: null,
    releasedAt: null,
    armedAvailableInr: 100,
    armedTotalInr: 250,
    ...patch,
  };
}

function memoryTrial(initial: TrialRow | null) {
  let trial = initial == null ? null : { ...initial };
  const saves: TrialRow[] = [];
  return {
    saves,
    loadTrial: async () => (trial == null ? null : { ...trial }),
    saveTrial: async (next: TrialRow) => {
      trial = { ...next };
      saves.push({ ...next });
    },
    read: () => (trial == null ? null : { ...trial }),
    write: (next: TrialRow | null) => {
      trial = next == null ? null : { ...next };
    },
  };
}

function goodProbe() {
  return {
    readOnly: true as const,
    suitable: true,
    reason: "Flat isolated account. No order was sent.",
    marginMode: "isolated",
    marginModeSource: "sub_account_api" as const,
    identityVerified: true,
    walletUserId: 42,
    marginAccounts: [{ id: 42, isSubAccount: false, marginMode: "isolated", matchesWalletUserId: true }],
    positionCount: 0,
    orderCount: 0,
    walletAvailableInr: 1000,
    walletTotalInr: 2000,
    walletUnitNote: null,
    leverage: null,
    product: null,
    host: "https://api.india.delta.exchange",
    methodsUsed: ["GET /v2/wallet/balances", "GET /v2/users/trading_preferences", "GET /v2/sub_accounts"],
  };
}

const quietPanel = async () => ({}) as LivePanel;

async function withAdminEnv(run: () => Promise<void>): Promise<void> {
  const previous = {
    key: process.env.DELTA_API_KEY,
    secret: process.env.DELTA_API_SECRET,
    unlock: process.env.DESK_LIVE_UNLOCK,
    owner: process.env.SHORTLINE_LEASE_OWNER,
    dir: process.env.SHORTLINE_STATE_DIR,
    epoch: currentLeaseEpoch(),
  };
  process.env.DELTA_API_KEY = "test-key";
  process.env.DELTA_API_SECRET = "test-secret";
  process.env.DESK_LIVE_UNLOCK = "I_UNDERSTAND_LIVE_RISK";
  delete process.env.SHORTLINE_LEASE_OWNER;
  delete process.env.SHORTLINE_STATE_DIR;
  noteLeaseEpoch(null);
  try {
    await run();
  } finally {
    if (previous.key == null) delete process.env.DELTA_API_KEY;
    else process.env.DELTA_API_KEY = previous.key;
    if (previous.secret == null) delete process.env.DELTA_API_SECRET;
    else process.env.DELTA_API_SECRET = previous.secret;
    if (previous.unlock == null) delete process.env.DESK_LIVE_UNLOCK;
    else process.env.DESK_LIVE_UNLOCK = previous.unlock;
    if (previous.owner == null) delete process.env.SHORTLINE_LEASE_OWNER;
    else process.env.SHORTLINE_LEASE_OWNER = previous.owner;
    if (previous.dir == null) delete process.env.SHORTLINE_STATE_DIR;
    else process.env.SHORTLINE_STATE_DIR = previous.dir;
    noteLeaseEpoch(previous.epoch);
  }
}

test("two simultaneous arm requests cannot both create a trial", async () => {
  await withAdminEnv(async () => {
    const store = memoryTrial(null);
    const hold = defer();
    const entered = defer();
    let probes = 0;
    const io = {
      loadTrial: store.loadTrial,
      saveTrial: store.saveTrial,
      auditLive: async () => undefined,
      panel: quietPanel,
      riskPolicy: testingRiskPolicy(500, 85),
      probeAccount: async () => {
        probes += 1;
        if (probes === 1) {
          entered.resolve();
          await hold.promise;
        }
        return goodProbe();
      },
    };
    const first = armLiveTrial(ARM_PHRASE, NOW, io);
    try {
      await entered.promise;
      const second = armLiveTrial(ARM_PHRASE, NOW, io);
      await Promise.resolve();
      assert.equal(probes, 1);
      hold.resolve();
      const settled = await Promise.allSettled([first, second]);
      const saved = settled.filter((item) => item.status === "fulfilled");
      const refused = settled.filter((item) => item.status === "rejected");
      assert.equal(saved.length, 1);
      assert.equal(refused.length, 1);
      assert.match(String((refused[0] as PromiseRejectedResult).reason), /already armed/);
      assert.equal(store.saves.length, 1);
      assert.equal(store.read()?.killedAt, null);
      assert.equal(store.read()?.releasedAt, null);
      assert.equal(store.read()?.armedAvailableInr, 1000);
    } finally {
      hold.resolve();
      await first.catch(() => undefined);
    }
  });
});

test("arm is refused when the wallet total needed for the trial loss limit is missing", async () => {
  await withAdminEnv(async () => {
    const store = memoryTrial(null);
    const io = {
      loadTrial: store.loadTrial,
      saveTrial: store.saveTrial,
      auditLive: async () => undefined,
      panel: quietPanel,
      riskPolicy: testingRiskPolicy(500, 85),
      probeAccount: async () => ({ ...goodProbe(), walletTotalInr: null }),
    };
    await assert.rejects(() => armLiveTrial(ARM_PHRASE, NOW, io), /Trial loss limit cannot be enforced/);
    assert.equal(store.saves.length, 0);
    assert.equal(store.read(), null);
  });
});

test("an armed trial is not overwritten by another arm", async () => {
  await withAdminEnv(async () => {
    const initial = trialRow({ armedAt: NOW - 60_000, expiresAt: NOW + 60_000, armedAvailableInr: 80 });
    const store = memoryTrial(initial);
    let probes = 0;
    const io = {
      loadTrial: store.loadTrial,
      saveTrial: store.saveTrial,
      auditLive: async () => undefined,
      panel: quietPanel,
      riskPolicy: testingRiskPolicy(500, 85),
      probeAccount: async () => {
        probes += 1;
        return goodProbe();
      },
    };
    const settled = await Promise.allSettled([armLiveTrial(ARM_PHRASE, NOW, io), armLiveTrial(ARM_PHRASE, NOW, io)]);
    assert.equal(settled.every((item) => item.status === "rejected"), true);
    for (const item of settled) {
      if (item.status === "rejected") assert.match(String(item.reason), /already armed/);
    }
    assert.equal(probes, 0);
    assert.equal(store.saves.length, 0);
    assert.deepEqual(store.read(), initial);
  });
});

test("arm racing with kill cannot clear the kill latch", async () => {
  await withAdminEnv(async () => {
    const store = memoryTrial(trialRow());
    const hold = defer();
    const entered = defer();
    const io = {
      loadTrial: store.loadTrial,
      saveTrial: store.saveTrial,
      auditLive: async () => undefined,
      panel: quietPanel,
      riskPolicy: testingRiskPolicy(500, 85),
      probeAccount: async () => {
        const current = store.read();
        if (current) store.write({ ...current, killedAt: NOW });
        entered.resolve();
        await hold.promise;
        return goodProbe();
      },
    };
    const arming = armLiveTrial(ARM_PHRASE, NOW, io);
    try {
      await entered.promise;
      let killFinished = false;
      const killing = killLiveTrial(KILL_PHRASE, NOW + 5, io).finally(() => {
        killFinished = true;
      });
      await Promise.resolve();
      assert.equal(killFinished, false);
      hold.resolve();
      await assert.rejects(arming, /The trial changed during arm/);
      await killing;
      assert.equal(store.saves.every((row) => row.killedAt != null), true);
      assert.notEqual(store.read()?.killedAt, null);
    } finally {
      hold.resolve();
      await arming.catch(() => undefined);
    }
  });
});

test("arm racing with return to paper cannot overwrite the release", async () => {
  await withAdminEnv(async () => {
    const store = memoryTrial(trialRow());
    const hold = defer();
    const entered = defer();
    let bookReads = 0;
    const io = {
      loadTrial: store.loadTrial,
      saveTrial: store.saveTrial,
      auditLive: async () => undefined,
      panel: quietPanel,
      riskPolicy: testingRiskPolicy(500, 85),
      readExchangeBook: async () => {
        bookReads += 1;
        return { sizes: [], orderBook: "empty" as const };
      },
      probeAccount: async () => {
        const current = store.read();
        if (current) store.write({ ...current, releasedAt: NOW });
        entered.resolve();
        await hold.promise;
        return goodProbe();
      },
    };
    const arming = armLiveTrial(ARM_PHRASE, NOW, io);
    try {
      await entered.promise;
      let releaseFinished = false;
      const releasing = returnToPaper(PAPER_PHRASE, NOW + 5, io).finally(() => {
        releaseFinished = true;
      });
      await Promise.resolve();
      assert.equal(releaseFinished, false);
      assert.equal(bookReads, 0);
      hold.resolve();
      await assert.rejects(arming, /The trial changed during arm/);
      await releasing;
      assert.equal(bookReads, 0);
      assert.equal(store.saves.every((row) => row.releasedAt != null), true);
      assert.equal(store.read()?.releasedAt, NOW);
    } finally {
      hold.resolve();
      await arming.catch(() => undefined);
    }
  });
});

test("a lost or unavailable worker lease refuses arm, kill, and return to paper", async () => {
  await withAdminEnv(async () => {
    const cases: Array<{ name: string; prepare: () => void; renew: () => Promise<boolean> }> = [
      {
        name: "missing epoch",
        prepare: () => {
          process.env.SHORTLINE_LEASE_OWNER = "worker-a";
          noteLeaseEpoch(null);
        },
        renew: async () => true,
      },
      {
        name: "renew refused",
        prepare: () => {
          process.env.SHORTLINE_LEASE_OWNER = "worker-a";
          noteLeaseEpoch(4);
        },
        renew: async () => false,
      },
      {
        name: "renew unavailable",
        prepare: () => {
          process.env.SHORTLINE_LEASE_OWNER = "worker-a";
          noteLeaseEpoch(4);
        },
        renew: async () => {
          throw new Error("lease store unavailable");
        },
      },
    ];
    for (const item of cases) {
      item.prepare();
      const store = memoryTrial(trialRow());
      let probes = 0;
      let renews = 0;
      let bookReads = 0;
      const io = {
        loadTrial: store.loadTrial,
        saveTrial: store.saveTrial,
        auditLive: async () => undefined,
        panel: quietPanel,
      riskPolicy: testingRiskPolicy(500, 85),
        renewAdminLease: async () => {
          renews += 1;
          return item.renew();
        },
        readExchangeBook: async () => {
          bookReads += 1;
          return { sizes: [], orderBook: "empty" as const };
        },
        probeAccount: async () => {
          probes += 1;
          return goodProbe();
        },
      };
      await assert.rejects(armLiveTrial(ARM_PHRASE, NOW, io), /Worker lease was lost/);
      await assert.rejects(killLiveTrial(KILL_PHRASE, NOW, io), /Worker lease was lost/);
      await assert.rejects(returnToPaper(PAPER_PHRASE, NOW, io), /Worker lease was lost/);
      assert.equal(store.saves.length, 0, item.name);
      assert.equal(bookReads, 0, item.name);
      if (item.name === "missing epoch") {
        assert.equal(renews, 0, item.name);
        assert.equal(probes, 0, item.name);
      }
      assert.equal(store.read()?.killedAt, null);
      assert.equal(store.read()?.releasedAt, null);
      assert.equal(store.read()?.armedAvailableInr, 100);
    }

    noteLeaseEpoch(null);
    delete process.env.SHORTLINE_LEASE_OWNER;
    const store = memoryTrial(trialRow());
    let checks = 0;
    await assert.rejects(
      armLiveTrial(ARM_PHRASE, NOW, {
        loadTrial: store.loadTrial,
        saveTrial: store.saveTrial,
        auditLive: async () => undefined,
        panel: quietPanel,
      riskPolicy: testingRiskPolicy(500, 85),
        renewAdminLease: async () => {
          checks += 1;
          return checks === 1;
        },
        probeAccount: async () => goodProbe(),
      }),
      /Worker lease was lost/,
    );
    assert.equal(checks, 2);
    assert.equal(store.saves.length, 0);
  });
});

test("an expired trial can still be armed from a read-only probe and a changed row is not saved", async () => {
  await withAdminEnv(async () => {
    const calls: LiveCall[] = [];
    const store = memoryTrial(trialRow());
    await armLiveTrial(ARM_PHRASE, NOW, {
      loadTrial: store.loadTrial,
      saveTrial: store.saveTrial,
      auditLive: async () => undefined,
      panel: quietPanel,
      riskPolicy: testingRiskPolicy(500, 85),
      exchange: {
        async call(input) {
          calls.push(input);
          if (input.method !== "GET") throw new Error(`arm sent ${input.method} ${input.path}`);
          if (input.path === "/v2/wallet/balances") {
            return { success: true, result: [{ asset_symbol: "INR", available_balance: "100000", balance: "250000", user_id: 42 }] };
          }
          if (input.path === "/v2/users/trading_preferences") {
            return { success: true, result: { user_id: 42 } };
          }
          if (input.path === "/v2/sub_accounts") {
            return { success: true, result: [{ id: 42, margin_mode: "isolated", is_sub_account: false }] };
          }
          if (input.path === "/v2/positions/margined" || input.path === "/v2/orders" || input.path === "/v2/products") {
            return { success: true, result: [] };
          }
          return { success: true, result: [] };
        },
      },
    });
    assert.equal(calls.length > 0, true);
    assert.equal(calls.every((call) => call.method === "GET"), true);
    assert.equal(store.saves.length, 1);
    assert.equal(store.read()?.armedAt, NOW);
    assert.equal(store.read()?.expiresAt, NOW + TRIAL_MS);
    assert.equal(store.read()?.killedAt, null);
    assert.equal(store.read()?.releasedAt, null);
    assert.equal(store.read()?.armedAvailableInr, 100000);

    const moved = memoryTrial(trialRow({ armedAvailableInr: 100 }));
    await assert.rejects(
      armLiveTrial(ARM_PHRASE, NOW, {
        loadTrial: moved.loadTrial,
        saveTrial: moved.saveTrial,
        auditLive: async () => undefined,
        panel: quietPanel,
      riskPolicy: testingRiskPolicy(500, 85),
        probeAccount: async () => {
          const current = moved.read();
          if (current) moved.write({ ...current, armedAvailableInr: 999 });
          return goodProbe();
        },
      }),
      /The trial changed during arm/,
    );
    assert.equal(moved.saves.length, 0);
    assert.equal(moved.read()?.armedAvailableInr, 999);
    assert.equal(moved.read()?.armedAt, NOW - TRIAL_MS - 5_000);
  });
});



test("authority lease state is shared across duplicate module instances", async () => {
  const duplicate = await import(new URL("./live/authority.ts?duplicate=lease-state", import.meta.url).href);
  const previous = currentLeaseEpoch();
  try {
    noteLeaseEpoch(7319);
    assert.equal(duplicate.currentLeaseEpoch(), 7319);
    duplicate.noteLeaseEpoch(7320);
    assert.equal(currentLeaseEpoch(), 7320);
  } finally {
    noteLeaseEpoch(previous);
  }
});
