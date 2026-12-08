/**
 * Live-execution safety rules. Pure: no network and no database.
 *
 * Emergency reduction is not a liquidation. Delta India closes stay
 * reduce-only limit IOC. No market order is sent. The buy limit starts at the
 * existing cover (entry plus at least 100 bps, the stop if that is higher, and
 * the latest mark when the exchange sent one) and steps 1% then 2% higher.
 * Each step still requires a fresh position read. A timeout is not a rejection
 * and is not a second order until that read returns.
 */

export type CoverInput = {
  attempt: number;
  entryUsd: number | null;
  stopUsd: number | null;
  markUsd: number | null;
  slippageBps: number;
};

export function coverLimitPrice(input: CoverInput): number | null {
  const entry = input.entryUsd != null && input.entryUsd > 0 ? input.entryUsd : null;
  const mark = input.markUsd != null && input.markUsd > 0 ? input.markUsd : null;
  if (entry == null && mark == null) return null;
  const slip = Number.isFinite(input.slippageBps) ? input.slippageBps : 0;
  const fromEntry = entry == null ? 0 : entry * (1 + Math.max(slip, 100) / 10_000);
  const stop = input.stopUsd != null && input.stopUsd > fromEntry ? input.stopUsd : null;
  const fromStop = stop == null ? 0 : stop * (1 + Math.min(Math.max(slip, 0), 100) / 10_000);
  const base = Math.max(fromEntry, fromStop, mark ?? 0);
  if (!(base > 0)) return null;
  const step = Math.min(3, Math.max(1, Math.floor(input.attempt))) - 1;
  return base * (1 + step / 100);
}

export type WorkingClose = {
  productId: number;
  reduceOnly: boolean;
  side: string;
  state: string;
  stopOrderType: string | null;
};

/** A resting reduce-only buy that is not a stop or target. IOC should not linger. */
export function closeAlreadyWorking(orders: readonly WorkingClose[], productId: number): boolean {
  return orders.some(
    (order) =>
      order.productId === productId &&
      order.reduceOnly &&
      order.side === "buy" &&
      (order.state === "open" || order.state === "pending") &&
      order.stopOrderType !== "stop_loss_order" &&
      order.stopOrderType !== "take_profit_order",
  );
}

/**
 * Signal, candle, and database failures do not authorize an entry.
 * An armed trial still reconciles the exchange after a signal failure.
 * A database outage does not authorize an entry. Management of a confirmed
 * short is the outage manager's decision, not this flag.
 */
export function liveFollowUp(input: {
  signalFailed: boolean;
  trialLoaded: boolean;
  manageExchange: boolean;
}): { runExchange: boolean; blockNewEntries: boolean } {
  if (!input.trialLoaded || !input.manageExchange) {
    return { runExchange: false, blockNewEntries: true };
  }
  return { runExchange: true, blockNewEntries: input.signalFailed };
}

/**
 * A loaded live trial with no in-memory lease epoch must not post.
 * A null epoch is not ownership. A database outage is not this case:
 * the trial row did not load, so the outage manager still runs.
 * Paper mode does not run the exchange, so a missing epoch does not block it.
 */
export function missingEpochBlocksLiveExchange(input: {
  trialLoaded: boolean;
  runExchange: boolean;
  leaseEpoch: number | null;
}): boolean {
  return input.trialLoaded && input.runExchange && input.leaseEpoch == null;
}

/** New entries need the gate, fresh market data, and a complete proposal. Management does not. */
export function entryAllowed(input: {
  gateEntries: boolean;
  blockNewEntries: boolean;
  marketOk: boolean;
  proposalReady: boolean;
  riskApproved: boolean;
}): boolean {
  return (
    input.gateEntries &&
    !input.blockNewEntries &&
    input.marketOk &&
    input.proposalReady &&
    input.riskApproved
  );
}

export const RELEASE_TOKEN_UNSAVED =
  "DATABASE RELEASE LATCHED. Management token was not updated. No new entry was authorized. The saved position was not cleared.";

/**
 * Database release committed and the management token still does not show it.
 * A saved short or an unresolved client order is still on the token. Callers
 * must not mark that token flat and must not authorize an entry.
 */
export function releaseLeftTokenBehind(
  trial: { releasedAt: number | null },
  token: {
    releasedAt: number | null;
    inflight: unknown;
    flatAt: number | null;
    confirmedShortSize: number | null;
  } | null,
): boolean {
  if (trial.releasedAt == null || token == null || token.releasedAt != null) return false;
  if (token.inflight) return true;
  return token.flatAt == null && token.confirmedShortSize != null && token.confirmedShortSize !== 0;
}

export function releaseToPaperDecision(input: {
  now: number;
  killedAt: number | null;
  expiresAt: number;
  exchangeSizes: readonly number[] | null;
  orderBook: "empty" | "open" | "unknown";
  executionInFlight: boolean;
}): { ok: true } | { ok: false; error: string } {
  if (input.executionInFlight) {
    return {
      ok: false,
      error: "A live execution is in flight. Return to paper was not applied. Management continues.",
    };
  }
  if (input.exchangeSizes == null) {
    return {
      ok: false,
      error: "Exchange positions could not be read. Return to paper was not applied. Management continues.",
    };
  }
  const open = input.exchangeSizes.filter((size) => size !== 0);
  if (open.length > 0) {
    return {
      ok: false,
      error: `Exchange still shows open size ${open.join(", ")}. Return to paper was not applied. Management continues.`,
    };
  }
  if (input.orderBook !== "empty") {
    return {
      ok: false,
      error: "Resting orders are not a confirmed empty list. Return to paper was not applied. Management continues.",
    };
  }
  if (input.killedAt == null && input.now < input.expiresAt) {
    return {
      ok: false,
      error: "Type KILL LIVE before RETURN TO PAPER while the hour is still running. Nothing was sent.",
    };
  }
  return { ok: true };
}

export type StoredAudit = {
  kind: string;
  at: string;
  payload: Record<string, unknown>;
};

export type ExecutionView = {
  executionAt: string | null;
  executionResult: string | null;
  lastError: string | null;
  positionStatus: "open" | "flat" | "unconfirmed";
  stopConfirmed: boolean;
  positionSymbol: string | null;
  positionSize: number | null;
  manualIntervention: boolean;
  alert: string | null;
  usePassFields: boolean;
  pass: Record<string, unknown> | null;
};

const LEGACY_PROTECTED = new Set(["protected", "stop-restored"]);
const LEGACY_FLAT = new Set(["flattened", "killed"]);

function numOrNull(value: unknown): number | null {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** A pass counts as exchange-confirmed only when this process recorded the read, or a legacy status that was itself gated on that read. */
export function exchangeConfirmed(payload: Record<string, unknown>): boolean {
  if (payload.positionConfirmed === true) return true;
  if (payload.positionConfirmed === false) return false;
  const status = typeof payload.status === "string" ? payload.status : "";
  const size = numOrNull(payload.positionSize);
  if (LEGACY_PROTECTED.has(status)) return size != null && size < 0;
  if (LEGACY_FLAT.has(status)) return size === 0;
  return false;
}

/**
 * The newest live-pass or live-error wins. A later error hides a stale success
 * without deleting it. Flat and protected are never inferred from an older row.
 * A pass older than the cycle budget, or a stale worker heartbeat, is not a
 * current protected position.
 */
export function presentExecution(
  rows: Array<StoredAudit | null>,
  clock?: { now: number; staleAfterMs: number; heartbeatAt?: string | null },
): ExecutionView {
  const relevant = rows.filter((row): row is StoredAudit => row != null && (row.kind === "live-pass" || row.kind === "live-error"));
  relevant.sort((a, b) => {
    if (a.at === b.at) return a.kind === "live-error" ? -1 : 1;
    return a.at < b.at ? 1 : -1;
  });
  const latest = relevant[0];
  if (!latest) {
    return {
      executionAt: null,
      executionResult: null,
      lastError: null,
      positionStatus: "unconfirmed",
      stopConfirmed: false,
      positionSymbol: null,
      positionSize: null,
      manualIntervention: false,
      alert: null,
      usePassFields: false,
      pass: null,
    };
  }
  if (latest.kind === "live-error") {
    const message = textOrNull(latest.payload.message) ?? "Live pass failed.";
    return {
      executionAt: latest.at,
      executionResult: "live-error",
      lastError: message,
      positionStatus: "unconfirmed",
      stopConfirmed: false,
      positionSymbol: null,
      positionSize: null,
      manualIntervention: true,
      alert: message,
      usePassFields: false,
      pass: null,
    };
  }
  const payload = latest.payload;
  const status = textOrNull(payload.status) ?? "unknown";
  const confirmed = exchangeConfirmed(payload);
  const size = numOrNull(payload.positionSize);
  const alert = textOrNull(payload.alert);
  const stopConfirmed = confirmed && LEGACY_PROTECTED.has(status);
  let positionStatus: ExecutionView["positionStatus"] = "unconfirmed";
  if (confirmed && size != null && size !== 0) positionStatus = "open";
  else if (confirmed && (size === 0 || LEGACY_FLAT.has(status))) positionStatus = "flat";
  const manualIntervention =
    !confirmed ||
    status === "unprotected" ||
    status === "kill-latched" ||
    (positionStatus === "open" && !stopConfirmed) ||
    /CRITICAL|UNPROTECTED|KILL LATCHED/.test(alert ?? "");
  const view: ExecutionView = {
    executionAt: latest.at,
    executionResult: status,
    lastError: textOrNull(payload.error),
    positionStatus,
    stopConfirmed,
    positionSymbol: confirmed ? textOrNull(payload.positionSymbol) : null,
    positionSize: confirmed ? size : null,
    manualIntervention,
    alert,
    usePassFields: true,
    pass: payload,
  };
  if (clock && executionClockIsStale(latest.at, clock)) {
    return {
      ...view,
      executionResult: "stale",
      lastError: textOrNull(payload.error) ?? "Last exchange-confirmed pass is older than the cycle budget.",
      positionStatus: "unconfirmed",
      stopConfirmed: false,
      positionSymbol: null,
      positionSize: null,
      manualIntervention: true,
      alert: "STALE: last exchange-confirmed pass is older than the cycle budget. Position is UNCONFIRMED. Manual intervention required.",
      usePassFields: false,
      pass: null,
    };
  }
  if (status === "kill-latched" && view.positionStatus === "flat") {
    return { ...view, positionStatus: "unconfirmed", stopConfirmed: false, manualIntervention: true };
  }
  return view;
}

function executionClockIsStale(
  executionAt: string,
  clock: { now: number; staleAfterMs: number; heartbeatAt?: string | null },
): boolean {
  const executionAge = ageOf(executionAt, clock.now);
  if (executionAge == null || executionAge > clock.staleAfterMs) return true;
  if ("heartbeatAt" in clock) {
    const beat = ageOf(clock.heartbeatAt ?? null, clock.now);
    if (beat == null || beat > clock.staleAfterMs) return true;
  }
  return false;
}

function ageOf(iso: string | null, now: number): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, now - parsed);
}
