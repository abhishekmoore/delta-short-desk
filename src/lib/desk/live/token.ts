export const TOKEN_SCHEMA_VERSION = 1;
export const KILL_BOOK_UNREADABLE = "KILL LATCHED — CLOSE NOT SENT — ORDER BOOK UNREADABLE";
export const ENTRY_OUTCOME_UNKNOWN = "ENTRY OUTCOME UNKNOWN. No entry, stop, or flatten was sent.";
export const STOP_OUTCOME_UNKNOWN = "STOP OUTCOME UNKNOWN. No second stop was sent.";
export const FLATTEN_OUTCOME_UNKNOWN = "FLATTEN OUTCOME UNKNOWN. No second close was sent.";
export const KILL_ENTRY_UNKNOWN = "KILL LATCHED — CLOSE NOT SENT — ENTRY OUTCOME UNKNOWN";
export const KILL_FLATTEN_UNKNOWN = "KILL LATCHED — CLOSE NOT SENT — FLATTEN OUTCOME UNKNOWN";

export type InflightRole = "entry" | "stop" | "flat";

export type InflightRecord = {
  role: InflightRole;
  clientOrderId: string;
  trialId: string;
  productId: number;
  productSymbol: string;
  attempt: number;
  sentAt: number;
  shortGeneration: number;
  /** Validated stop from the entry intent. Not an entry price and not a size. */
  stopPriceUsd?: number;
};

export type StopIntent = {
  trialId: string;
  productId: number;
  productSymbol: string;
  shortGeneration: number;
  stopPriceUsd: number;
  source: "entry-intent" | "book-confirmed";
  intentAt: number;
  boundConfirmedAt: number;
  boundSize: number;
};

export type ManagementToken = {
  schemaVersion: 1;
  trialId: string;
  armedAt: number;
  expiresAt: number;
  killedAt: number | null;
  releasedAt: number | null;
  armedAvailableInr: number;
  armedTotalInr: number | null;
  lastSuccessfulDbReadAt: number;
  leaseOwner: string | null;
  leaseEpoch: number;
  productId: number | null;
  productSymbol: string | null;
  shortGeneration: number;
  confirmedShortSize: number | null;
  confirmedAt: number | null;
  stopIntent: StopIntent | null;
  inflight: InflightRecord | null;
  mode: "manage";
};

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > max) return null;
  return value;
}

export function parseStopIntent(value: unknown): StopIntent | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const trialId = text(row.trialId, 64);
  const productSymbol = text(row.productSymbol, 64);
  if (!trialId || !productSymbol) return null;
  if (!finite(row.productId) || row.productId <= 0) return null;
  if (!finite(row.shortGeneration) || row.shortGeneration < 1) return null;
  if (!finite(row.stopPriceUsd) || row.stopPriceUsd <= 0) return null;
  if (row.source !== "entry-intent" && row.source !== "book-confirmed") return null;
  if (!finite(row.intentAt) || !finite(row.boundConfirmedAt) || !finite(row.boundSize)) return null;
  if (row.boundSize >= 0) return null;
  return {
    trialId,
    productId: row.productId,
    productSymbol,
    shortGeneration: row.shortGeneration,
    stopPriceUsd: row.stopPriceUsd,
    source: row.source,
    intentAt: row.intentAt,
    boundConfirmedAt: row.boundConfirmedAt,
    boundSize: row.boundSize,
  };
}

export function parseInflight(value: unknown): InflightRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.role !== "entry" && row.role !== "stop" && row.role !== "flat") return null;
  const clientOrderId = text(row.clientOrderId, 64);
  const trialId = text(row.trialId, 64);
  const productSymbol = text(row.productSymbol, 64);
  if (!clientOrderId || !trialId || !productSymbol) return null;
  if (!finite(row.productId) || row.productId <= 0) return null;
  if (!finite(row.attempt) || row.attempt < 0) return null;
  if (!finite(row.sentAt) || !finite(row.shortGeneration) || row.shortGeneration < 0) return null;
  if (row.stopPriceUsd != null && (!finite(row.stopPriceUsd) || row.stopPriceUsd <= 0)) return null;
  return {
    role: row.role,
    clientOrderId,
    trialId,
    productId: row.productId,
    productSymbol,
    attempt: row.attempt,
    sentAt: row.sentAt,
    shortGeneration: row.shortGeneration,
    ...(finite(row.stopPriceUsd) ? { stopPriceUsd: row.stopPriceUsd } : {}),
  };
}

/** Invalid JSON, a foreign mode, or a credential-shaped field grants nothing. */
export function parseManagementToken(value: unknown): ManagementToken | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== TOKEN_SCHEMA_VERSION || row.mode !== "manage") return null;
  for (const banned of ["apiKey", "apiSecret", "secret", "entriesAllowed", "unlock"]) {
    if (banned in row) return null;
  }
  const trialId = text(row.trialId, 64);
  if (!trialId) return null;
  if (!finite(row.armedAt) || row.armedAt <= 0 || !finite(row.expiresAt) || row.expiresAt <= row.armedAt) return null;
  if (row.killedAt != null && !finite(row.killedAt)) return null;
  if (row.releasedAt != null && !finite(row.releasedAt)) return null;
  if (!finite(row.armedAvailableInr) || row.armedAvailableInr < 0) return null;
  if (row.armedTotalInr != null && !finite(row.armedTotalInr)) return null;
  if (!finite(row.lastSuccessfulDbReadAt) || !finite(row.leaseEpoch) || row.leaseEpoch < 0) return null;
  if (row.leaseOwner != null && !text(row.leaseOwner, 200)) return null;
  if (row.productId != null && (!finite(row.productId) || row.productId <= 0)) return null;
  if (row.productSymbol != null && !text(row.productSymbol, 64)) return null;
  if (!finite(row.shortGeneration) || row.shortGeneration < 0) return null;
  if (row.confirmedShortSize != null && (!finite(row.confirmedShortSize) || row.confirmedShortSize >= 0)) return null;
  if (row.confirmedAt != null && !finite(row.confirmedAt)) return null;
  const stopIntent = row.stopIntent == null ? null : parseStopIntent(row.stopIntent);
  if (row.stopIntent != null && !stopIntent) return null;
  const inflight = row.inflight == null ? null : parseInflight(row.inflight);
  if (row.inflight != null && !inflight) return null;
  return {
    schemaVersion: 1,
    trialId,
    armedAt: row.armedAt,
    expiresAt: row.expiresAt,
    killedAt: finite(row.killedAt) ? row.killedAt : null,
    releasedAt: finite(row.releasedAt) ? row.releasedAt : null,
    armedAvailableInr: row.armedAvailableInr,
    armedTotalInr: finite(row.armedTotalInr) ? row.armedTotalInr : null,
    lastSuccessfulDbReadAt: row.lastSuccessfulDbReadAt,
    leaseOwner: typeof row.leaseOwner === "string" ? row.leaseOwner : null,
    leaseEpoch: row.leaseEpoch,
    productId: finite(row.productId) ? row.productId : null,
    productSymbol: typeof row.productSymbol === "string" ? row.productSymbol : null,
    shortGeneration: row.shortGeneration,
    confirmedShortSize: finite(row.confirmedShortSize) ? row.confirmedShortSize : null,
    confirmedAt: finite(row.confirmedAt) ? row.confirmedAt : null,
    stopIntent,
    inflight,
    mode: "manage",
  };
}

export function stopIntentBinds(
  token: ManagementToken,
  intent: StopIntent,
  fresh: { productId: number; symbol: string; size: number },
  now: number,
): boolean {
  if (token.releasedAt != null || token.mode !== "manage") return false;
  if (intent.trialId !== token.trialId) return false;
  if (token.productId == null || intent.productId !== token.productId || intent.productId !== fresh.productId) return false;
  if (token.productSymbol == null || intent.productSymbol !== token.productSymbol || intent.productSymbol !== fresh.symbol) return false;
  if (intent.shortGeneration !== token.shortGeneration || token.shortGeneration < 1) return false;
  if (token.confirmedAt == null || intent.boundConfirmedAt !== token.confirmedAt) return false;
  if (!(intent.stopPriceUsd > 0) || !(fresh.size < 0)) return false;
  if (intent.intentAt > now + 60_000) return false;
  return true;
}

export function applyTrial(
  current: ManagementToken | null,
  trial: {
    id: string;
    armedAt: number;
    expiresAt: number;
    killedAt: number | null;
    releasedAt: number | null;
    armedAvailableInr: number;
    armedTotalInr: number | null;
  },
  now: number,
  owner: string | null,
  epoch: number,
): ManagementToken {
  const base = current && current.trialId === trial.id ? current : null;
  return {
    schemaVersion: 1,
    trialId: trial.id,
    armedAt: trial.armedAt,
    expiresAt: trial.expiresAt,
    killedAt: trial.killedAt,
    releasedAt: trial.releasedAt,
    armedAvailableInr: trial.armedAvailableInr,
    armedTotalInr: trial.armedTotalInr,
    lastSuccessfulDbReadAt: now,
    leaseOwner: owner,
    leaseEpoch: epoch,
    productId: base?.productId ?? null,
    productSymbol: base?.productSymbol ?? null,
    shortGeneration: base?.shortGeneration ?? 0,
    confirmedShortSize: base?.confirmedShortSize ?? null,
    confirmedAt: base?.confirmedAt ?? null,
    stopIntent: base?.stopIntent ?? null,
    inflight: base?.inflight ?? null,
    mode: "manage",
  };
}

export function bindConfirmedShort(
  token: ManagementToken,
  position: { productId: number; symbol: string; size: number },
  now: number,
  stopPriceUsd: number | null,
  source: StopIntent["source"] | null,
): ManagementToken {
  const generation = token.productId == null || token.productId === position.productId ? Math.max(token.shortGeneration, 1) : token.shortGeneration + 1;
  const sameProduct = token.productId == null || token.productId === position.productId;
  const confirmedAt = now;
  let stopIntent = sameProduct ? token.stopIntent : null;
  if (sameProduct && stopPriceUsd != null && stopPriceUsd > 0 && source && generation >= 1) {
    stopIntent = {
      trialId: token.trialId,
      productId: position.productId,
      productSymbol: position.symbol,
      shortGeneration: generation,
      stopPriceUsd,
      source,
      intentAt: now,
      boundConfirmedAt: confirmedAt,
      boundSize: position.size,
    };
  } else if (stopIntent && (stopIntent.productId !== position.productId || stopIntent.shortGeneration !== generation)) {
    stopIntent = null;
  }
  if (stopIntent && stopIntent.shortGeneration === generation) {
    stopIntent = { ...stopIntent, boundConfirmedAt: confirmedAt, boundSize: position.size };
  }
  return {
    ...token,
    productId: position.productId,
    productSymbol: position.symbol,
    shortGeneration: generation,
    confirmedShortSize: position.size,
    confirmedAt,
    stopIntent,
  };
}

