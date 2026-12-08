import { resolveConfig } from "../types.ts";
import { renewWorkerLease } from "../store.ts";
import { managementIntegrityOk, managementLockHeld, readManagementToken, stateDirFromEnv, writeManagementToken } from "./token-store.ts";
import type { InflightRole, ManagementToken } from "./token.ts";

export type DeskMonitor = {
  databaseUnavailable: boolean;
  observeOnly: boolean;
  authorityRevoked: boolean;
  auditUnsaved: boolean;
  phrase: string | null;
  manual: boolean;
};

let monitor: DeskMonitor = {
  databaseUnavailable: false,
  observeOnly: false,
  authorityRevoked: false,
  auditUnsaved: false,
  phrase: null,
  manual: false,
};
let leaseEpoch: number | null = null;
let readOnlyCycle = false;

export function peekDeskMonitor(): DeskMonitor {
  return { ...monitor };
}

export function setDeskMonitor(next: Partial<DeskMonitor>): void {
  monitor = { ...monitor, ...next };
}

export function noteLeaseEpoch(epoch: number | null): void {
  if (epoch == null) {
    leaseEpoch = null;
    return;
  }
  if (leaseEpoch !== epoch) readOnlyCycle = true;
  leaseEpoch = epoch;
}

export function noteReadOnlyCycle(): void {
  readOnlyCycle = true;
}

export function consumeReadOnlyCycle(): boolean {
  const value = readOnlyCycle;
  readOnlyCycle = false;
  return value;
}

export function currentLeaseEpoch(): number | null {
  return leaseEpoch;
}

async function renewIfFenced(): Promise<boolean> {
  if (leaseEpoch == null) return true;
  const owner = process.env.SHORTLINE_LEASE_OWNER?.trim() || "";
  if (!owner) return false;
  const ttl = Math.max(resolveConfig(process.env).cycleIntervalMs * 3, 90_000);
  try {
    return await renewWorkerLease(owner, leaseEpoch, ttl);
  } catch {
    return false;
  }
}

export async function rememberInflight(input: {
  role: InflightRole;
  clientOrderId: string;
  trialId: string;
  productId: number;
  productSymbol: string;
  attempt: number;
  shortGeneration: number;
  stopPriceUsd?: number | null;
}): Promise<boolean> {
  const dir = stateDirFromEnv();
  if (!dir || !managementLockHeld() || !(await managementIntegrityOk())) {
    setDeskMonitor({ authorityRevoked: true, manual: true, phrase: "LOCK INTEGRITY FAILED. No order was sent." });
    return false;
  }
  const token = await readManagementToken(dir);
  if (!token || token.releasedAt != null || token.inflight) return false;
  const next: ManagementToken = {
    ...token,
    inflight: {
      role: input.role,
      clientOrderId: input.clientOrderId,
      trialId: input.trialId,
      productId: input.productId,
      productSymbol: input.productSymbol,
      attempt: input.attempt,
      sentAt: Date.now(),
      shortGeneration: input.shortGeneration,
      ...(input.stopPriceUsd != null && input.stopPriceUsd > 0 ? { stopPriceUsd: input.stopPriceUsd } : {}),
    },
  };
  return writeManagementToken(dir, next);
}

/** Database-up post gate. Persists inflight when a state directory is configured. */
export async function gateLivePost(input: {
  role: InflightRole;
  clientOrderId: string;
  productId: number;
  productSymbol: string;
  attempt: number;
  stopPriceUsd?: number | null;
}): Promise<boolean> {
  if (!(await renewIfFenced())) return false;
  const dir = stateDirFromEnv();
  if (!dir || !managementLockHeld() || !(await managementIntegrityOk())) return false;
  const token = await readManagementToken(dir);
  if (!token || token.releasedAt != null || token.inflight) return false;
  return rememberInflight({
    ...input,
    trialId: token.trialId,
    shortGeneration: token.shortGeneration,
  });
}

/** Outage post gate. An entry is never authorized. */
export async function gateOutagePost(input: {
  role: InflightRole;
  clientOrderId: string;
  productId: number;
  productSymbol: string;
  attempt: number;
  trialId: string;
  shortGeneration: number;
  stopPriceUsd?: number | null;
  /** When PostgreSQL is up, a lost lease blocks the post. An outage cannot renew. */
  databaseAvailable: boolean;
}): Promise<boolean> {
  if (input.role === "entry") return false;
  if (input.databaseAvailable && !(await renewIfFenced())) return false;
  if (!managementLockHeld() || !(await managementIntegrityOk())) return false;
  return rememberInflight(input);
}

export async function renewAdminLease(): Promise<boolean> {
  return renewIfFenced();
}
