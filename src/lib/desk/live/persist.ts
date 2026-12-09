import { getSql, type Sql } from "@/lib/db";
import { redact } from "./sign.ts";
import type { TrialRow } from "./gate.ts";

async function db(): Promise<Sql> {
  return getSql();
}

type TrialDbRow = {
  id: string;
  armed_at: string | Date;
  expires_at: string | Date;
  killed_at: string | Date | null;
  released_at: string | Date | null;
  armed_available_inr: number | string;
  armed_total_inr: number | string | null;
};

const TRIAL_COLUMNS =
  "id, armed_at, expires_at, killed_at, released_at, armed_available_inr, armed_total_inr";

export const LEASE_LOST = "Worker lease was lost. Nothing was sent.";

export const TRIAL_CHANGED = {
  arm: "The trial changed during arm. Nothing was sent.",
  kill: "The trial changed during kill. Nothing was sent.",
  paper: "The trial changed during return. Nothing was sent.",
} as const;

function epochMs(value: string | Date | null): number | null {
  if (value == null) return null;
  const parsed = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function mapTrial(row: TrialDbRow): TrialRow {
  const armedAt = epochMs(row.armed_at);
  const expiresAt = epochMs(row.expires_at);
  if (armedAt == null || expiresAt == null) {
    throw new Error("Stored trial timestamps are unreadable. Nothing was sent.");
  }
  return {
    id: row.id,
    armedAt,
    expiresAt,
    killedAt: epochMs(row.killed_at),
    releasedAt: epochMs(row.released_at),
    armedAvailableInr: Number(row.armed_available_inr),
    armedTotalInr: row.armed_total_inr == null ? null : Number(row.armed_total_inr),
  };
}

async function selectTrial(sql: Sql, lock: boolean): Promise<TrialRow | null> {
  const rows = await sql.query<TrialDbRow>(
    `select ${TRIAL_COLUMNS} from live_trial where id = $1${lock ? " for update" : ""}`,
    ["current"],
  );
  const row = rows[0];
  return row ? mapTrial(row) : null;
}

export function trialsEqual(left: TrialRow | null, right: TrialRow | null): boolean {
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

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function isoOrNull(ms: number | null): string | null {
  return ms == null ? null : iso(ms);
}

export async function loadTrial(sql?: Sql): Promise<TrialRow | null> {
  const handle = sql ?? (await db());
  return selectTrial(handle, false);
}

/** Unconditional upsert. Admin transitions use commitTrialTransition instead. */
export async function saveTrial(trial: TrialRow): Promise<void> {
  const sql = await db();
  await sql.query(
    `insert into live_trial (id, armed_at, expires_at, killed_at, released_at, armed_available_inr, armed_total_inr)
     values ('current', $1, $2, $3, $4, $5, $6)
     on conflict (id) do update set
       armed_at = excluded.armed_at,
       expires_at = excluded.expires_at,
       killed_at = excluded.killed_at,
       released_at = excluded.released_at,
       armed_available_inr = excluded.armed_available_inr,
       armed_total_inr = excluded.armed_total_inr`,
    [
      iso(trial.armedAt),
      iso(trial.expiresAt),
      isoOrNull(trial.killedAt),
      isoOrNull(trial.releasedAt),
      trial.armedAvailableInr,
      trial.armedTotalInr,
    ],
  );
}

export type LeaseExpectation = {
  owner: string;
  epoch: number;
  ttlMs: number;
};

export type TrialTransition =
  | { kind: "arm"; expected: TrialRow | null; next: TrialRow; now: number }
  | { kind: "kill"; expected: TrialRow; at: number }
  | { kind: "paper"; expected: TrialRow; at: number };

/** Test hook. Production callers omit this. It runs inside the open transaction. */
export type TransitionHooks = {
  beforeLock?: () => Promise<void>;
  afterLeaseWrite?: () => Promise<void>;
};

type RuntimeLock = {
  owner: string | null;
  epoch: number;
};

function changed(kind: TrialTransition["kind"]): string {
  return TRIAL_CHANGED[kind];
}

function activeUnreleased(row: TrialRow, now: number): boolean {
  return row.releasedAt == null && row.killedAt == null && now < row.expiresAt;
}

function leaseIsUsable(lease: LeaseExpectation | null | undefined): lease is LeaseExpectation {
  if (!lease) return false;
  return (
    typeof lease.owner === "string" &&
    lease.owner.trim().length > 0 &&
    Number.isInteger(lease.epoch) &&
    lease.epoch >= 0 &&
    Number.isFinite(lease.ttlMs) &&
    lease.ttlMs >= 1
  );
}

/**
 * One transaction for ARM, KILL, and RETURN TO PAPER.
 * Locks the runtime row, then the trial row. The lease owner, epoch, and a
 * positive TTL are required. The lease extension is written here, so a failed
 * check rolls both back. There is no lease-free argument. The probe and
 * exchange reads stay outside this function.
 */
export async function commitTrialTransition(
  transition: TrialTransition,
  lease: LeaseExpectation,
  hooks?: TransitionHooks,
  sql?: Sql,
): Promise<TrialRow> {
  if (!leaseIsUsable(lease)) throw new Error(LEASE_LOST);
  const handle = sql ?? (await db());
  return handle.transaction(async (tx) => {
    if (hooks?.beforeLock) await hooks.beforeLock();
    await tx.query("set local lock_timeout = '5s'");
    await tx.query(
      `insert into desk_runtime (id, recovery_ok, entries_blocked, cycle_status)
       values ('primary', false, true, 'starting')
       on conflict (id) do nothing`,
    );
    const runtimeRows = await tx.query<{
      owner: string | null;
      lease_epoch: number | string;
      lease_until: string | Date | null;
    }>("select owner, lease_epoch, lease_until from desk_runtime where id = 'primary' for update");
    const runtime = runtimeRows[0];
    if (!runtime || !Number.isFinite(Number(runtime.lease_epoch))) {
      throw new Error("Trial lock was not acquired. Nothing was sent.");
    }
    const lockedRuntime: RuntimeLock = {
      owner: runtime.owner,
      epoch: Number(runtime.lease_epoch),
    };
    const locked = await selectTrial(tx, true);
    if (!trialsEqual(locked, transition.expected)) throw new Error(changed(transition.kind));
    if (transition.kind === "arm" && locked && activeUnreleased(locked, transition.now)) {
      throw new Error("A trial is already armed.");
    }
    if (lockedRuntime.owner !== lease.owner || lockedRuntime.epoch !== lease.epoch) {
      throw new Error(LEASE_LOST);
    }
    const renewed = await tx.query<{ lease_epoch: number | string }>(
      `update desk_runtime
       set lease_until = now() + ($3::int * interval '1 millisecond'), heartbeat_at = now()
       where id = 'primary' and owner = $1 and lease_epoch = $2
       returning lease_epoch`,
      [lease.owner, lease.epoch, Math.floor(lease.ttlMs)],
    );
    if (renewed.length === 0) throw new Error(LEASE_LOST);
    if (hooks?.afterLeaseWrite) await hooks.afterLeaseWrite();
    if (transition.kind === "arm") await writeArm(tx, transition.expected, transition.next);
    else if (transition.kind === "kill") await writeStamp(tx, "kill", transition.expected, transition.at);
    else await writeStamp(tx, "paper", transition.expected, transition.at);
    const written = await selectTrial(tx, false);
    if (transition.kind === "arm") {
      const goal: TrialRow = {
        ...transition.next,
        id: "current",
        killedAt: null,
        releasedAt: null,
      };
      if (!trialsEqual(written, goal)) throw new Error(TRIAL_CHANGED.arm);
      return goal;
    }
    if (!written) throw new Error(changed(transition.kind));
    if (transition.kind === "kill") {
      const goal = { ...transition.expected, killedAt: transition.at };
      if (!trialsEqual(written, goal)) throw new Error(TRIAL_CHANGED.kill);
      return written;
    }
    const goal = { ...transition.expected, releasedAt: transition.at };
    if (!trialsEqual(written, goal)) throw new Error(TRIAL_CHANGED.paper);
    return written;
  });
}

async function writeArm(tx: Sql, expected: TrialRow | null, next: TrialRow): Promise<void> {
  if (next.id !== "current") throw new Error(TRIAL_CHANGED.arm);
  if (!Number.isFinite(next.armedAt) || !Number.isFinite(next.expiresAt)) throw new Error(TRIAL_CHANGED.arm);
  if (!Number.isFinite(next.armedAvailableInr)) throw new Error("Arm amounts are unreadable. Nothing was sent.");
  if (next.armedTotalInr != null && !Number.isFinite(next.armedTotalInr)) {
    throw new Error("Arm amounts are unreadable. Nothing was sent.");
  }
  if (expected == null) {
    const inserted = await tx.query<{ id: string }>(
      `insert into live_trial (id, armed_at, expires_at, killed_at, released_at, armed_available_inr, armed_total_inr)
       select 'current', $1::timestamptz, $2::timestamptz, null, null, $3::numeric, $4::numeric
       where not exists (select 1 from live_trial where id = 'current')
       returning id`,
      [iso(next.armedAt), iso(next.expiresAt), next.armedAvailableInr, next.armedTotalInr],
    );
    if (inserted.length === 0) throw new Error(TRIAL_CHANGED.arm);
    return;
  }
  const updated = await tx.query<{ id: string }>(
    `update live_trial set
       armed_at = $7::timestamptz,
       expires_at = $8::timestamptz,
       killed_at = null,
       released_at = null,
       armed_available_inr = $9::numeric,
       armed_total_inr = $10::numeric
     where id = 'current'
       and armed_at = $1::timestamptz
       and expires_at = $2::timestamptz
       and killed_at is not distinct from $3::timestamptz
       and released_at is not distinct from $4::timestamptz
       and armed_available_inr = $5::numeric
       and armed_total_inr is not distinct from $6::numeric
     returning id`,
    [
      iso(expected.armedAt),
      iso(expected.expiresAt),
      isoOrNull(expected.killedAt),
      isoOrNull(expected.releasedAt),
      expected.armedAvailableInr,
      expected.armedTotalInr,
      iso(next.armedAt),
      iso(next.expiresAt),
      next.armedAvailableInr,
      next.armedTotalInr,
    ],
  );
  if (updated.length === 0) throw new Error(TRIAL_CHANGED.arm);
}

async function writeStamp(tx: Sql, kind: "kill" | "paper", expected: TrialRow, at: number): Promise<void> {
  if (!Number.isFinite(at)) throw new Error(changed(kind));
  const column = kind === "kill" ? "killed_at" : "released_at";
  const updated = await tx.query<{ id: string }>(
    `update live_trial set ${column} = $7::timestamptz
     where id = 'current'
       and armed_at = $1::timestamptz
       and expires_at = $2::timestamptz
       and killed_at is not distinct from $3::timestamptz
       and released_at is not distinct from $4::timestamptz
       and armed_available_inr = $5::numeric
       and armed_total_inr is not distinct from $6::numeric
     returning id`,
    [
      iso(expected.armedAt),
      iso(expected.expiresAt),
      isoOrNull(expected.killedAt),
      isoOrNull(expected.releasedAt),
      expected.armedAvailableInr,
      expected.armedTotalInr,
      iso(at),
    ],
  );
  if (updated.length === 0) throw new Error(changed(kind));
}

export async function auditLive(kind: string, payload: unknown): Promise<void> {
  const sql = await db();
  await sql.query("insert into live_audit (id, at, kind, payload) values ($1, $2, $3, $4)", [
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    new Date().toISOString(),
    kind,
    JSON.stringify(redact(payload)),
  ]);
}

export async function loadLastAudit(kind: string): Promise<{ kind: string; at: string; payload: Record<string, unknown> } | null> {
  const sql = await db();
  const rows = await sql.query<{ kind: string; at: string | Date; payload: unknown }>(
    "select kind, at, payload from live_audit where kind = $1 order by at desc limit 1",
    [kind],
  );
  const row = rows[0];
  if (!row) return null;
  const payload = typeof row.payload === "string" ? (JSON.parse(row.payload) as unknown) : row.payload;
  const at = new Date(row.at).toISOString();
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { kind: row.kind, at, payload: {} };
  return { kind: row.kind, at, payload: payload as Record<string, unknown> };
}

/**
 * Newest-first close losses from live-pass audits.
 * Protected and blocked rows are not closes. The raw payload is not returned.
 * A missing walletLossInr, or a window that ends before the table does, is unknown.
 * An empty table is a known streak input of no closes.
 */
export async function loadRecentCloseLosses(): Promise<
  { known: true; closes: { walletLossInr: number | null }[] } | { known: false }
> {
  const sql = await db();
  const closes: { walletLossInr: number | null }[] = [];
  let before: string | null = null;
  type AuditRow = { at: string | Date; payload: unknown };
  for (let page = 0; page < 5; page += 1) {
    const rows: AuditRow[] = await sql.query<AuditRow>(
      before
        ? "select at, payload from live_audit where kind = $1 and at < $2 order by at desc limit 100"
        : "select at, payload from live_audit where kind = $1 order by at desc limit 100",
      before ? ["live-pass", before] : ["live-pass"],
    );
    for (const row of rows) {
      const payload = typeof row.payload === "string" ? (JSON.parse(row.payload) as unknown) : row.payload;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { known: false };
      const record = payload as Record<string, unknown>;
      const status = typeof record.status === "string" ? record.status : "";
      if (status !== "flattened" && status !== "killed") continue;
      const loss = record.walletLossInr;
      if (typeof loss === "number" && Number.isFinite(loss)) closes.push({ walletLossInr: loss });
      else if (typeof loss === "string" && loss.trim() !== "" && Number.isFinite(Number(loss))) closes.push({ walletLossInr: Number(loss) });
      else return { known: false };
    }
    if (rows.length < 100) return { known: true, closes };
    const last: AuditRow | undefined = rows[rows.length - 1];
    if (!last) return { known: false };
    const at: string = last.at instanceof Date ? last.at.toISOString() : String(last.at);
    if (!at || at === before) return { known: false };
    before = at;
  }
  return { known: false };
}