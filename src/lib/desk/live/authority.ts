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

type AuthorityState = {
  monitor: DeskMonitor;
  leaseEpoch: number | null;
  readOnlyCycle: boolean;
};

// Nitro can emit the worker and server actions into separate chunks. A module-local
// variable is then duplicated, so the worker's lease epoch is invisible to ARM/KILL.
// Keep the authority state on globalThis: every bundled copy in this Node process
// resolves the same object, while a process restart starts with a clean state.
const authorityGlobal = globalThis as typeof globalThis & {
  __shortlineAuthorityState?: AuthorityState;
};

const state: AuthorityState =
  authorityGlobal.__shortlineAuthorityState ??=
    {
      monitor: {
        databaseUnavailable: false,
        observeOnly: false,
        authorityRevoked: false,
        auditUnsaved: false,
        phrase: null,
        manual: false,
      },
      leaseEpoch: null,
      readOnlyCycle: false,
    };

export function peekDeskMonitor(): DeskMonitor {
  return { ...state.monitor };
}

export function setDeskMonitor(next: Partial<DeskMonitor>): void {
  state.monitor = { ...state.monitor, ...next };
}

export function noteLeaseEpoch(epoch: number | null): void {
  if (epoch == null) {
    state.leaseEpoch = null;
    return;
  }
  if (state.leaseEpoch !== epoch) state.state.readOnlyCycle = true;
  state.leaseEpoch = epoch;
}

export function noteReadOnlyCycle(): void {
  readOnlyCycle = true;
}

export function consumeReadOnlyCycle(): boolean {
  const value = state.readOnlyCycle;
  state.readOnlyCycle = false;
  return value;
}

export function currentLeaseEpoch(): number | null {
  return state.leaseEpoch;
}

async function renewIfFenced(): Promise<boolean> {
  if (state.leaseEpoch == null) return true;
  const owner = process.env.SHORTLINE_LEASE_OWNER?.trim() || "";
  if (!owner) return false;
  const ttl = Math.max(resolveConfig(process.env).cycleIntervalMs * 3, 90_000);
  try {
    return await renewWorkerLease(owner, state.leaseEpoch, ttl);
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
