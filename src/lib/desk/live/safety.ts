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
 * A database outage fails closed: the trial row is the only proof a session exists.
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

export function releaseToPaperDecision(input: {
  now: number;
  killedAt: number | null;
  expiresAt: number;
  exchangeSizes: readonly number[] | null;
}): { ok: true } | { ok: false; error: string } {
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
 */
export function presentExecution(rows: Array<StoredAudit | null>): ExecutionView {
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
    (positionStatus === "open" && !stopConfirmed) ||
    /CRITICAL|UNPROTECTED/.test(alert ?? "");
  return {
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
}
