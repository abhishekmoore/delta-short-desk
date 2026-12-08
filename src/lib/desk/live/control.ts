import { ARM_PHRASE, KILL_PHRASE, PAPER_PHRASE, TRIAL_MS, UNLOCK_VALUE, assessTrial, type TrialRow } from "./gate.ts";
import { createDeltaExchange } from "./http.ts";
import { auditLive, loadLastAudit, loadTrial, saveTrial } from "./persist.ts";
import { INDIA_API_ORIGIN } from "./product.ts";
import { readMarginedBook, readOrderBook } from "./reconcile.ts";
import { presentExecution, releaseToPaperDecision } from "./safety.ts";
import { ORDER_LIST_QUERY, runLiveSession, type LiveIntent } from "./session.ts";
import { probeAccount } from "./probe.ts";
import { liveExecutionInFlight, withLiveLock } from "./lock.ts";
import { loadRuntime } from "../store.ts";
import { resolveConfig } from "../types.ts";

export type LivePanel = {
  mode: "PAPER" | "LIVE";
  entriesAllowed: boolean;
  unlockConfigured: boolean;
  credentialsConfigured: boolean;
  armedAt: string | null;
  expiresAt: string | null;
  secondsLeft: number | null;
  killed: boolean;
  reasons: string[];
  lastStatus: string | null;
  lastError: string | null;
  walletAvailableInr: number | null;
  marginInr: number | null;
  notionalInr: number | null;
  leverage: number | null;
  feesInr: number | null;
  fundingInr: number | null;
  entryUsd: number | null;
  stopUsd: number | null;
  takeProfitUsd: number | null;
  realizedPnlUsd: number | null;
  unrealizedPnlUsd: number | null;
  positionSymbol: string | null;
  positionSize: number | null;
  positionStatus: "open" | "flat" | "unconfirmed";
  stopConfirmed: boolean;
  manualIntervention: boolean;
  executionAt: string | null;
  alert: string | null;
  plannedLossInr: number | null;
  marginMode: string | null;
  openPnlInr: number | null;
  walletLossInr: number | null;
  inrPerUsd: number | null;
};

function keysPresent(): boolean {
  return Boolean(process.env.DELTA_API_KEY?.trim() && process.env.DELTA_API_SECRET?.trim());
}

function numOrNull(value: unknown): number | null {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function openSizes(body: unknown): number[] | null {
  const book = readMarginedBook(body);
  return book.ok ? book.sizes : null;
}

function killIntent(trial: TrialRow, now: number): LiveIntent {
  return {
    apiBase: INDIA_API_ORIGIN,
    now,
    cycleBucket: Math.floor(now / 60_000),
    trialId: trial.id,
    entriesAllowed: false,
    kill: true,
    armedAvailableInr: trial.armedAvailableInr,
    armedTotalInr: trial.armedTotalInr,
    heldSymbol: null,
    heldStopUsd: null,
    tickSize: null,
    symbol: null,
    productId: null,
    settlingAsset: "",
    quotingAsset: "",
    contractType: "",
    notionalType: "",
    tradable: false,
    tradableReason: null,
    entryUsd: null,
    stopUsd: null,
    takeProfitUsd: null,
    contractValue: null,
    initialMargin: null,
    exchangeLeverageCap: 1,
    configuredLeverageCap: 2,
    feeRate: 0,
    fundingRate: 0,
    slippageBps: 100,
    minQty: 1,
    maxQty: null,
    riskApproved: false,
    riskApprovedQty: 0,
  };
}

export async function livePanel(now = Date.now()): Promise<LivePanel> {
  const trial = await loadTrial().catch(() => null);
  const gate = assessTrial({
    unlock: process.env.DESK_LIVE_UNLOCK,
    trial,
    now,
    killed: trial?.killedAt != null,
  });
  const pass = await loadLastAudit("live-pass").catch(() => null);
  const failure = await loadLastAudit("live-error").catch(() => null);
  const runtime = await loadRuntime().catch(() => null);
  const staleAfterMs = Math.max(resolveConfig(process.env).cycleIntervalMs, 1) * 2.5;
  const execution = presentExecution([pass, failure], {
    now,
    staleAfterMs,
    heartbeatAt: runtime?.heartbeatAt ?? null,
  });
  const payload = execution.usePassFields && execution.pass ? execution.pass : {};
  const shown = trial && trial.releasedAt == null ? trial : null;
  return {
    mode: gate.mode,
    entriesAllowed: gate.entriesAllowed,
    unlockConfigured: process.env.DESK_LIVE_UNLOCK === UNLOCK_VALUE,
    credentialsConfigured: keysPresent(),
    armedAt: shown ? new Date(shown.armedAt).toISOString() : null,
    expiresAt: shown ? new Date(shown.expiresAt).toISOString() : null,
    secondsLeft: shown ? Math.max(0, Math.ceil((shown.expiresAt - now) / 1000)) : null,
    killed: shown?.killedAt != null,
    reasons: gate.reasons,
    lastStatus: execution.executionResult,
    lastError: execution.lastError,
    executionAt: execution.executionAt,
    positionStatus: execution.positionStatus,
    stopConfirmed: execution.stopConfirmed,
    manualIntervention: execution.manualIntervention,
    walletAvailableInr: numOrNull(payload.walletAvailableInr) ?? (shown ? shown.armedAvailableInr : null),
    marginInr: numOrNull(payload.marginInr),
    notionalInr: numOrNull(payload.notionalInr),
    leverage: numOrNull(payload.leverage),
    feesInr: numOrNull(payload.feesInr),
    fundingInr: numOrNull(payload.fundingInr),
    entryUsd: numOrNull(payload.entryUsd),
    stopUsd: numOrNull(payload.stopUsd),
    takeProfitUsd: numOrNull(payload.takeProfitUsd),
    realizedPnlUsd: numOrNull(payload.realizedPnlUsd),
    unrealizedPnlUsd: numOrNull(payload.unrealizedPnlUsd),
    positionSymbol: execution.positionSymbol,
    positionSize: execution.positionSize,
    alert: execution.alert,
    plannedLossInr: numOrNull(payload.plannedLossInr),
    marginMode: textOrNull(payload.marginMode),
    openPnlInr: numOrNull(payload.openPnlInr),
    walletLossInr: numOrNull(payload.walletLossInr),
    inrPerUsd: numOrNull(payload.inrPerUsd),
  };
}

/** Manual only. Process start loads a saved trial if one exists. It never creates one. */
export async function armLiveTrial(confirm: string, now = Date.now()): Promise<LivePanel> {
  if (confirm !== ARM_PHRASE) throw new Error("Type ARM LIVE TRIAL to arm. Nothing was sent.");
  if (process.env.DESK_LIVE_UNLOCK !== UNLOCK_VALUE) {
    throw new Error("Set DESK_LIVE_UNLOCK=I_UNDERSTAND_LIVE_RISK on the server. The button alone cannot arm.");
  }
  const apiKey = process.env.DELTA_API_KEY?.trim() ?? "";
  const apiSecret = process.env.DELTA_API_SECRET?.trim() ?? "";
  if (!apiKey || !apiSecret) throw new Error("DELTA_API_KEY and DELTA_API_SECRET are missing. Nothing was sent.");
  const existing = await loadTrial();
  if (existing && existing.releasedAt == null && existing.killedAt == null && now < existing.expiresAt) {
    throw new Error("A trial is already armed.");
  }
  const exchange = createDeltaExchange({ apiBase: INDIA_API_ORIGIN, apiKey, apiSecret });
  const probe = await probeAccount(exchange, null);
  if (!probe.suitable || probe.walletAvailableInr == null) {
    throw new Error(`${probe.reason} Nothing was sent.`);
  }
  const trial: TrialRow = {
    id: "current",
    armedAt: now,
    expiresAt: now + TRIAL_MS,
    killedAt: null,
    releasedAt: null,
    armedAvailableInr: probe.walletAvailableInr,
    armedTotalInr: probe.walletTotalInr,
  };
  await saveTrial(trial);
  await auditLive("arm", { expiresAt: new Date(trial.expiresAt).toISOString(), availableInr: probe.walletAvailableInr });
  return livePanel(now);
}

export async function killLiveTrial(confirm: string, now = Date.now()): Promise<LivePanel> {
  return withLiveLock(() => killLiveTrialLocked(confirm, now));
}

async function killLiveTrialLocked(confirm: string, now: number): Promise<LivePanel> {
  if (confirm !== KILL_PHRASE) throw new Error("Type KILL LIVE to stop. Nothing was sent.");
  const trial = await loadTrial();
  if (!trial || trial.releasedAt != null) throw new Error("No live trial is armed.");
  await saveTrial({ ...trial, killedAt: now });
  await auditLive("kill", { at: new Date(now).toISOString() });
  const apiKey = process.env.DELTA_API_KEY?.trim() ?? "";
  const apiSecret = process.env.DELTA_API_SECRET?.trim() ?? "";
  if (apiKey && apiSecret) {
    try {
      const exchange = createDeltaExchange({ apiBase: INDIA_API_ORIGIN, apiKey, apiSecret });
      const last = await loadLastAudit("live-pass").catch(() => null);
      const stop = Number(last?.payload.stopUsd);
      const symbol = typeof last?.payload.positionSymbol === "string" ? last.payload.positionSymbol : null;
      const intent = killIntent({ ...trial, killedAt: now }, now);
      if (symbol) intent.symbol = symbol;
      if (symbol) intent.heldSymbol = symbol;
      if (Number.isFinite(stop) && stop > 0) {
        intent.stopUsd = stop;
        intent.heldStopUsd = stop;
      }
      const result = await runLiveSession(exchange, intent);
      await auditLive("live-pass", result);
    } catch (error) {
      await auditLive("live-error", {
        message: error instanceof Error ? error.message : "Kill flatten failed. The next worker cycle will retry.",
      });
    }
  }
  return livePanel(now);
}

export async function returnToPaper(confirm: string, now = Date.now()): Promise<LivePanel> {
  return withLiveLock(() => returnToPaperLocked(confirm, now));
}

async function returnToPaperLocked(confirm: string, now: number): Promise<LivePanel> {
  if (confirm !== PAPER_PHRASE) throw new Error("Type RETURN TO PAPER. Nothing was sent.");
  const trial = await loadTrial();
  if (!trial || trial.releasedAt != null) return livePanel(now);
  const apiKey = process.env.DELTA_API_KEY?.trim() ?? "";
  const apiSecret = process.env.DELTA_API_SECRET?.trim() ?? "";
  let exchangeSizes: number[] | null = null;
  let orderBook: "empty" | "open" | "unknown" = "unknown";
  if (apiKey && apiSecret) {
    const exchange = createDeltaExchange({ apiBase: INDIA_API_ORIGIN, apiKey, apiSecret });
    try {
      exchangeSizes = openSizes(await exchange.call({ method: "GET", path: "/v2/positions/margined" }));
    } catch {
      exchangeSizes = null;
    }
    try {
      const orders = readOrderBook(await exchange.call({ method: "GET", path: "/v2/orders", query: ORDER_LIST_QUERY }));
      if (!orders.ok || orders.truncated) orderBook = "unknown";
      else orderBook = orders.orders.length === 0 ? "empty" : "open";
    } catch {
      orderBook = "unknown";
    }
  }
  const decision = releaseToPaperDecision({
    now,
    killedAt: trial.killedAt,
    expiresAt: trial.expiresAt,
    exchangeSizes,
    orderBook,
    executionInFlight: liveExecutionInFlight(),
  });
  if (!decision.ok) throw new Error(decision.error);
  await saveTrial({ ...trial, releasedAt: now });
  await auditLive("paper", { at: new Date(now).toISOString() });
  return livePanel(now);
}
