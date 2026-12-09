import { ARM_PHRASE, KILL_PHRASE, PAPER_PHRASE, TRIAL_MS, UNLOCK_VALUE, assessTrial, type TrialRow } from "./gate.ts";
import { createDeltaExchange } from "./http.ts";
import { auditLive, commitTrialTransition, loadLastAudit, loadTrial, saveTrial, type LeaseExpectation } from "./persist.ts";
import { INDIA_API_ORIGIN } from "./product.ts";
import { readMarginedBook, readOrderBook } from "./reconcile.ts";
import { presentExecution, RELEASE_TOKEN_UNSAVED, releaseToPaperDecision } from "./safety.ts";
import { probeAccount, type ProbeReport } from "./probe.ts";
import { ORDER_LIST_QUERY, type LiveExchange } from "./session.ts";
import { liveExecutionInFlight, withLiveLock } from "./lock.ts";
import { loadRuntime } from "../store.ts";
import type { Sql } from "@/lib/db";
import { resolveConfig } from "../types.ts";
import { liveRiskSnapshot } from "./size.ts";
import { readRiskPolicy, type LiveRiskPolicy } from "./risk-policy.ts";
import { peekDeskMonitor, renewAdminLease, setDeskMonitor, currentLeaseEpoch } from "./authority.ts";
import { runOutageManagement } from "./outage.ts";
import { applyTrial, type ManagementToken } from "./token.ts";
import {
  localLeaseOwner,
  managementAuthorityRevoked,
  managementLockHeld,
  readManagementToken,
  stateDirFromEnv,
  writeManagementToken,
} from "./token-store.ts";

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
  databaseUnavailable: boolean;
  observeOnly: boolean;
  authorityRevoked: boolean;
  auditUnsaved: boolean;
  managementPhrase: string | null;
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

export async function livePanel(now = Date.now()): Promise<LivePanel> {
  let trial: TrialRow | null = null;
  let databaseReadFailed = false;
  try {
    trial = await loadTrial();
  } catch {
    databaseReadFailed = true;
  }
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
  const monitor = peekDeskMonitor();
  const databaseUnavailable = databaseReadFailed || monitor.databaseUnavailable;
  const payload = execution.usePassFields && execution.pass && !databaseUnavailable ? execution.pass : {};
  const shown = trial && trial.releasedAt == null ? trial : null;
  let positionStatus = execution.positionStatus;
  let stopConfirmed = execution.stopConfirmed;
  let manualIntervention = execution.manualIntervention || monitor.manual || databaseUnavailable;
  const alert = [monitor.phrase, execution.alert].filter((item): item is string => Boolean(item)).join(" ") || null;
  if (databaseUnavailable || monitor.observeOnly || monitor.authorityRevoked || monitor.auditUnsaved || execution.executionResult === "stale") {
    stopConfirmed = false;
    positionStatus = "unconfirmed";
    manualIntervention = true;
  }
  const reasons = databaseUnavailable
    ? ["Database unavailable. New entries are disabled.", ...gate.reasons]
    : gate.reasons;
  return {
    mode: gate.mode,
    entriesAllowed: databaseUnavailable ? false : gate.entriesAllowed,
    unlockConfigured: process.env.DESK_LIVE_UNLOCK === UNLOCK_VALUE,
    credentialsConfigured: keysPresent(),
    armedAt: shown ? new Date(shown.armedAt).toISOString() : null,
    expiresAt: shown ? new Date(shown.expiresAt).toISOString() : null,
    secondsLeft: shown ? Math.max(0, Math.ceil((shown.expiresAt - now) / 1000)) : null,
    killed: shown?.killedAt != null,
    reasons,
    lastStatus: execution.executionResult,
    lastError: execution.lastError,
    executionAt: execution.executionAt,
    positionStatus,
    stopConfirmed,
    manualIntervention,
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
    positionSymbol: positionStatus === "unconfirmed" ? null : execution.positionSymbol,
    positionSize: positionStatus === "unconfirmed" ? null : execution.positionSize,
    alert,
    plannedLossInr: numOrNull(payload.plannedLossInr),
    marginMode: textOrNull(payload.marginMode),
    openPnlInr: numOrNull(payload.openPnlInr),
    walletLossInr: numOrNull(payload.walletLossInr),
    inrPerUsd: numOrNull(payload.inrPerUsd),
    databaseUnavailable,
    observeOnly: monitor.observeOnly,
    authorityRevoked: monitor.authorityRevoked || managementAuthorityRevoked(),
    auditUnsaved: monitor.auditUnsaved,
    managementPhrase: monitor.phrase,
  };
}

type ArmIo = {
  loadTrial?: () => Promise<TrialRow | null>;
  saveTrial?: (trial: TrialRow) => Promise<void>;
  auditLive?: (kind: string, payload: unknown) => Promise<void>;
  probeAccount?: (exchange: LiveExchange, productId: number | null) => Promise<ProbeReport>;
  exchange?: LiveExchange;
  renewAdminLease?: () => Promise<boolean>;
  panel?: (now: number) => Promise<LivePanel>;
  readExchangeBook?: () => Promise<{ sizes: number[] | null; orderBook: "empty" | "open" | "unknown" }>;
  /**
   * Test seam. Production never sets this. A false return is a failed token
   * write after the database latch, not permission to clear the saved position.
   */
  writeManagementToken?: (dir: string, token: ManagementToken) => Promise<boolean>;
  /** Production omits this. Tests pass the PostgreSQL handle used for the atomic transition. */
  sql?: Sql;
  /**
   * Test seam. Production reads process.env through readRiskPolicy.
   * A missing policy refuses the arm. It does not insert a loss cap.
   */
  riskPolicy?: LiveRiskPolicy | null;
};

function refuseArmed(existing: TrialRow | null, now: number): void {
  if (existing && existing.releasedAt == null && existing.killedAt == null && now < existing.expiresAt) {
    throw new Error("A trial is already armed.");
  }
}

function sameTrial(left: TrialRow | null, right: TrialRow | null): boolean {
  if (left == null || right == null) return left == null && right == null;
  return (
    left.id === right.id &&
    left.armedAt === right.armedAt &&
    left.expiresAt === right.expiresAt &&
    left.killedAt === right.killedAt &&
    left.releasedAt === right.releasedAt &&
    left.armedAvailableInr === right.armedAvailableInr &&
    left.armedTotalInr === right.armedTotalInr
  );
}

/** A missing epoch is not ownership when this process has a worker owner. A failed renew is a lost lease. */
async function assertAdminLease(renew: () => Promise<boolean>): Promise<void> {
  const owner = process.env.SHORTLINE_LEASE_OWNER?.trim() ?? "";
  if (owner && currentLeaseEpoch() == null) {
    throw new Error("Worker lease was lost. Nothing was sent.");
  }
  let held = false;
  try {
    held = await renew();
  } catch {
    held = false;
  }
  if (!held) throw new Error("Worker lease was lost. Nothing was sent.");
}

/** Injected loadTrial or saveTrial is the in-memory test seam. Production calls do not pass either, and requireAdminLease fails closed. */
function usesMemoryTrial(io?: ArmIo): boolean {
  return Boolean(io?.saveTrial || io?.loadTrial);
}

/** Production arm, kill, and return. Missing owner or epoch is not a lease. */
function requireAdminLease(): LeaseExpectation {
  const owner = process.env.SHORTLINE_LEASE_OWNER?.trim() ?? "";
  const epoch = currentLeaseEpoch();
  if (!owner || epoch == null) {
    throw new Error("Worker lease was lost. Nothing was sent.");
  }
  const ttlMs = Math.max(resolveConfig(process.env).cycleIntervalMs * 3, 90_000);
  return { owner, epoch, ttlMs };
}

function armPolicy(io?: ArmIo): LiveRiskPolicy | { error: string } {
  if (io && Object.prototype.hasOwnProperty.call(io, "riskPolicy")) {
    return io.riskPolicy ?? { error: "Risk policy is not configured. Nothing was sent." };
  }
  const read = readRiskPolicy(process.env);
  if (!read.ok) return { error: "Risk policy is not configured. Nothing was sent." };
  return read.policy;
}

/** Manual only. Process start loads a saved trial if one exists. It never creates one. */
export async function armLiveTrial(confirm: string, now = Date.now(), io?: ArmIo): Promise<LivePanel> {
  if (confirm !== ARM_PHRASE) throw new Error("Type ARM LIVE TRIAL to arm. Nothing was sent.");
  if (process.env.DESK_LIVE_UNLOCK !== UNLOCK_VALUE) {
    throw new Error("Set DESK_LIVE_UNLOCK=I_UNDERSTAND_LIVE_RISK on the server. The button alone cannot arm.");
  }
  const apiKey = process.env.DELTA_API_KEY?.trim() ?? "";
  const apiSecret = process.env.DELTA_API_SECRET?.trim() ?? "";
  if (!apiKey || !apiSecret) throw new Error("DELTA_API_KEY and DELTA_API_SECRET are missing. Nothing was sent.");
  return withLiveLock(() => armLiveTrialLocked(now, apiKey, apiSecret, io));
}

async function armLiveTrialLocked(now: number, apiKey: string, apiSecret: string, io?: ArmIo): Promise<LivePanel> {
  if (!usesMemoryTrial(io)) return armLiveTrialAtomic(now, apiKey, apiSecret, io);
  const load = io?.loadTrial ?? loadTrial;
  const save = io?.saveTrial ?? saveTrial;
  const audit = io?.auditLive ?? auditLive;
  const renew = io?.renewAdminLease ?? renewAdminLease;
  const probeFor = io?.probeAccount ?? probeAccount;
  const panel = io?.panel ?? livePanel;
  await assertAdminLease(renew);
  const snapshot = await load();
  refuseArmed(snapshot, now);
  const exchange = io?.exchange ?? createDeltaExchange({ apiBase: INDIA_API_ORIGIN, apiKey, apiSecret });
  const probe = await probeFor(exchange, null);
  if (!probe.suitable || probe.walletAvailableInr == null) {
    throw new Error(`${probe.reason} Nothing was sent.`);
  }
  const policy = armPolicy(io);
  if ("error" in policy) throw new Error(policy.error);
  const risk = liveRiskSnapshot({ availableInr: probe.walletAvailableInr, totalInr: probe.walletTotalInr, policy });
  if ("error" in risk) throw new Error(risk.error);
  await assertAdminLease(renew);
  const current = await load();
  if (!sameTrial(snapshot, current)) {
    throw new Error("The trial changed during arm. Nothing was sent.");
  }
  refuseArmed(current, now);
  const trial: TrialRow = {
    id: "current",
    armedAt: now,
    expiresAt: now + TRIAL_MS,
    killedAt: null,
    releasedAt: null,
    armedAvailableInr: probe.walletAvailableInr,
    armedTotalInr: probe.walletTotalInr,
  };
  await save(trial);
  await audit("arm", { expiresAt: new Date(trial.expiresAt).toISOString(), availableInr: probe.walletAvailableInr });
  return panel(now);
}

async function armLiveTrialAtomic(now: number, apiKey: string, apiSecret: string, io?: ArmIo): Promise<LivePanel> {
  const audit = io?.auditLive ?? auditLive;
  const probeFor = io?.probeAccount ?? probeAccount;
  const panel = io?.panel ?? livePanel;
  requireAdminLease();
  const snapshot = await loadTrial(io?.sql);
  refuseArmed(snapshot, now);
  const exchange = io?.exchange ?? createDeltaExchange({ apiBase: INDIA_API_ORIGIN, apiKey, apiSecret });
  const probe = await probeFor(exchange, null);
  if (!probe.suitable || probe.walletAvailableInr == null) {
    throw new Error(`${probe.reason} Nothing was sent.`);
  }
  const policy = armPolicy(io);
  if ("error" in policy) throw new Error(policy.error);
  const risk = liveRiskSnapshot({ availableInr: probe.walletAvailableInr, totalInr: probe.walletTotalInr, policy });
  if ("error" in risk) throw new Error(risk.error);
  const lease = requireAdminLease();
  const trial: TrialRow = {
    id: "current",
    armedAt: now,
    expiresAt: now + TRIAL_MS,
    killedAt: null,
    releasedAt: null,
    armedAvailableInr: probe.walletAvailableInr,
    armedTotalInr: probe.walletTotalInr,
  };
  await commitTrialTransition({ kind: "arm", expected: snapshot, next: trial, now }, lease, undefined, io?.sql);
  await audit("arm", { expiresAt: new Date(trial.expiresAt).toISOString(), availableInr: probe.walletAvailableInr });
  return panel(now);
}

export async function killLiveTrial(confirm: string, now = Date.now(), io?: ArmIo): Promise<LivePanel> {
  return withLiveLock(() => killLiveTrialLocked(confirm, now, io));
}

async function killLiveTrialLocked(confirm: string, now: number, io?: ArmIo): Promise<LivePanel> {
  if (confirm !== KILL_PHRASE) throw new Error("Type KILL LIVE to stop. Nothing was sent.");
  const memory = usesMemoryTrial(io);
  const load = memory ? (io?.loadTrial ?? loadTrial) : () => loadTrial(io?.sql);
  const save = io?.saveTrial ?? saveTrial;
  const audit = io?.auditLive ?? auditLive;
  const panel = io?.panel ?? livePanel;
  let trial: TrialRow | null = null;
  let trialLoaded = true;
  try {
    trial = await load();
  } catch {
    trialLoaded = false;
  }
  if (trialLoaded && memory) await assertAdminLease(io?.renewAdminLease ?? renewAdminLease);
  if (trialLoaded && !memory) {
    const lease = requireAdminLease();
    if (!trial || trial.releasedAt != null) throw new Error("No live trial is armed.");
    await commitTrialTransition({ kind: "kill", expected: trial, at: now }, lease, undefined, io?.sql);
    await audit("kill", { at: new Date(now).toISOString() }).catch(() => {
      setDeskMonitor({ auditUnsaved: true, manual: true, phrase: "AUDIT UNSAVED. The kill latch was still written." });
    });
  } else if (trialLoaded) {
    if (!trial || trial.releasedAt != null) throw new Error("No live trial is armed.");
    await save({ ...trial, killedAt: now });
    await audit("kill", { at: new Date(now).toISOString() }).catch(() => {
      setDeskMonitor({ auditUnsaved: true, manual: true, phrase: "AUDIT UNSAVED. The kill latch was still written." });
    });
  }
  const dir = stateDirFromEnv();
  if (dir) {
    if (!managementLockHeld()) throw new Error("Management lock is not held. No order was sent.");
    const current = await readManagementToken(dir);
    const next = trial
      ? applyTrial(
          current,
          { ...trial, killedAt: now },
          now,
          process.env.SHORTLINE_LEASE_OWNER ?? localLeaseOwner(),
          currentLeaseEpoch() ?? 0,
        )
      : current
        ? { ...current, killedAt: now }
        : null;
    const writeToken = io?.writeManagementToken ?? writeManagementToken;
    if (!next || !(await writeToken(dir, next))) {
      setDeskMonitor({
        manual: true,
        observeOnly: true,
        databaseUnavailable: false,
        phrase: "KILL LATCHED. Management token was not updated. No order was sent. The saved position was not cleared.",
      });
      throw new Error("KILL LATCHED. Management token was not updated. No order was sent. The saved position was not cleared.");
    }
  } else if (!trialLoaded) {
    throw new Error("Database unavailable and no management lock is held. No order was sent.");
  }
  const apiKey = process.env.DELTA_API_KEY?.trim() ?? "";
  const apiSecret = process.env.DELTA_API_SECRET?.trim() ?? "";
  if (apiKey && apiSecret && dir && managementLockHeld()) {
    const exchange = createDeltaExchange({ apiBase: INDIA_API_ORIGIN, apiKey, apiSecret });
    const outage = await runOutageManagement({ now, exchange, readOnly: false, databaseAvailable: trialLoaded });
    setDeskMonitor({
      databaseUnavailable: !trialLoaded,
      observeOnly: outage.observeOnly,
      phrase: outage.phrase,
      manual: outage.manual || !trialLoaded,
      authorityRevoked: managementAuthorityRevoked(),
    });
  } else {
    setDeskMonitor({
      databaseUnavailable: !trialLoaded,
      observeOnly: true,
      manual: true,
      phrase: "KILL LATCHED. No order was sent. Set SHORTLINE_STATE_DIR before a close can be managed.",
    });
  }
  return panel(now);
}

export async function returnToPaper(confirm: string, now = Date.now(), io?: ArmIo): Promise<LivePanel> {
  return withLiveLock(() => returnToPaperLocked(confirm, now, io));
}

async function returnToPaperLocked(confirm: string, now: number, io?: ArmIo): Promise<LivePanel> {
  if (confirm !== PAPER_PHRASE) throw new Error("Type RETURN TO PAPER. Nothing was sent.");
  const memory = usesMemoryTrial(io);
  const load = memory ? (io?.loadTrial ?? loadTrial) : () => loadTrial(io?.sql);
  const save = io?.saveTrial ?? saveTrial;
  const audit = io?.auditLive ?? auditLive;
  const panel = io?.panel ?? livePanel;
  let trial: TrialRow | null = null;
  try {
    trial = await load();
  } catch {
    throw new Error("Database unavailable. Return to paper was not applied. Management continues.");
  }
  if (memory) await assertAdminLease(io?.renewAdminLease ?? renewAdminLease);
  else requireAdminLease();
  if (!trial || trial.releasedAt != null) return panel(now);
  const dir = stateDirFromEnv();
  const token = dir && managementLockHeld() ? await readManagementToken(dir) : null;
  if (token?.inflight) {
    throw new Error("An exchange request is unresolved. Return to paper was not applied. Management continues.");
  }
  const apiKey = process.env.DELTA_API_KEY?.trim() ?? "";
  const apiSecret = process.env.DELTA_API_SECRET?.trim() ?? "";
  let exchangeSizes: number[] | null = null;
  let orderBook: "empty" | "open" | "unknown" = "unknown";
  if (io?.readExchangeBook) {
    const book = await io.readExchangeBook();
    exchangeSizes = book.sizes;
    orderBook = book.orderBook;
  } else if (apiKey && apiSecret) {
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
  const writeToken = async () => {
    if (dir && managementLockHeld()) {
      const current = token ?? (await readManagementToken(dir));
      const write = io?.writeManagementToken ?? writeManagementToken;
      if (current && !(await write(dir, { ...current, releasedAt: now }))) {
        if (!memory) {
          setDeskMonitor({
            manual: true,
            observeOnly: true,
            databaseUnavailable: false,
            phrase: RELEASE_TOKEN_UNSAVED,
          });
          throw new Error(RELEASE_TOKEN_UNSAVED);
        }
        throw new Error("Management token was not updated. Return to paper was not applied.");
      }
    }
  };
  if (memory) {
    await writeToken();
    await save({ ...trial, releasedAt: now });
  } else {
    await commitTrialTransition({ kind: "paper", expected: trial, at: now }, requireAdminLease(), undefined, io?.sql);
    await writeToken();
  }
  await audit("paper", { at: new Date(now).toISOString() }).catch(() => {
    setDeskMonitor({ auditUnsaved: true, manual: true, phrase: "AUDIT UNSAVED. Paper release was still written." });
  });
  return panel(now);
}
