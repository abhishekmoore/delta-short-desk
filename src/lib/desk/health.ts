import type { RuntimeSnapshot } from "./types.ts";

export function assessHealth(input: {
  runtime: RuntimeSnapshot | null;
  now: number;
  intervalMs: number;
  openUnverified: number;
  persistenceOk: boolean;
}): { ok: boolean; stale: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!input.persistenceOk) reasons.push("Database persistence failed.");
  const runtime = input.runtime;
  if (!runtime || !runtime.recoveryOk) reasons.push("Recovery has not completed.");
  const budget = Math.max(input.intervalMs, 1) * 2.5;
  const heartbeatAge = ageMs(runtime?.heartbeatAt ?? null, input.now);
  const managementAge = ageMs(runtime?.lastManagementAt ?? null, input.now);
  const heartbeatStale = heartbeatAge == null || heartbeatAge > budget;
  const managementStale = managementAge == null || managementAge > budget;
  if (heartbeatStale) reasons.push("Worker heartbeat is stale.");
  if (managementStale) reasons.push("Last successful management pass is older than the cycle budget.");
  if (input.openUnverified > 0) {
    reasons.push(`${input.openUnverified} open short(s) have no fresh quote.`);
  }
  return { ok: reasons.length === 0, stale: heartbeatStale || managementStale, reasons };
}

function ageMs(iso: string | null, now: number): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, now - t);
}

export function emptyRuntime(): RuntimeSnapshot {
  return {
    recoveryOk: false,
    entriesBlocked: true,
    heartbeatAt: null,
    lastManagementAt: null,
    lastDiscoveryAt: null,
    lastTickerAt: null,
    lastCandleAt: null,
    cycleStatus: "starting",
    detail: "Worker has not completed recovery.",
    owner: null,
  };
}

export function isOperationalReason(text: string): boolean {
  return (
    text === "Database persistence failed." ||
    text === "Recovery has not completed." ||
    text === "Worker heartbeat is stale." ||
    text.startsWith("Last successful management pass") ||
    /open short\(s\) have no fresh quote\.$/.test(text)
  );
}
