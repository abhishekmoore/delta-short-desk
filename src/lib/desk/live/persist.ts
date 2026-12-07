import { getSql, type Sql } from "@/lib/db";
import { redact } from "./sign.ts";
import type { TrialRow } from "./gate.ts";

async function db(): Promise<Sql> {
  return getSql();
}

export async function loadTrial(): Promise<TrialRow | null> {
  const sql = await db();
  const rows = await sql.query<{
    id: string;
    armed_at: string | Date;
    expires_at: string | Date;
    killed_at: string | Date | null;
    released_at: string | Date | null;
    armed_available_inr: number;
    armed_total_inr: number | null;
  }>("select id, armed_at, expires_at, killed_at, released_at, armed_available_inr, armed_total_inr from live_trial where id = $1", [
    "current",
  ]);
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    armedAt: new Date(row.armed_at).getTime(),
    expiresAt: new Date(row.expires_at).getTime(),
    killedAt: row.killed_at ? new Date(row.killed_at).getTime() : null,
    releasedAt: row.released_at ? new Date(row.released_at).getTime() : null,
    armedAvailableInr: Number(row.armed_available_inr),
    armedTotalInr: row.armed_total_inr == null ? null : Number(row.armed_total_inr),
  };
}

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
      new Date(trial.armedAt).toISOString(),
      new Date(trial.expiresAt).toISOString(),
      trial.killedAt ? new Date(trial.killedAt).toISOString() : null,
      trial.releasedAt ? new Date(trial.releasedAt).toISOString() : null,
      trial.armedAvailableInr,
      trial.armedTotalInr,
    ],
  );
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
