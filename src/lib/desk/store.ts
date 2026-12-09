import { getSql, type Sql } from "@/lib/db";
import { freshAccount } from "./paper.ts";
import type { Book } from "./orchestrate.ts";
import { emptyRuntime } from "./health.ts";
import type { MarketPublicationRow } from "./market/publish.ts";
import type { Account, DeskView, PaperPosition, QueuedProposal, RuntimeSnapshot, TokenProfile } from "./types.ts";

function asJson<T>(value: unknown): T {
  if (typeof value === "string") return JSON.parse(value) as T;
  return value as T;
}

export async function loadBook(startingEquity: number, sql?: Sql): Promise<Book> {
  const db = sql ?? (await getSql());
  const accounts = await db.query<{
    cash: number;
    realized_pnl: number;
    peak_equity: number;
    halted: boolean;
    halt_reason: string | null;
    fees_paid: number;
  }>("select cash, realized_pnl, peak_equity, halted, halt_reason, fees_paid from paper_account where id = $1", [
    "primary",
  ]);
  const account: Account = accounts[0]
    ? {
        cash: Number(accounts[0].cash),
        realizedPnl: Number(accounts[0].realized_pnl),
        peakEquity: Number(accounts[0].peak_equity),
        halted: Boolean(accounts[0].halted),
        haltReason: accounts[0].halt_reason,
        feesPaid: Number(accounts[0].fees_paid),
      }
    : freshAccount(startingEquity);
  const positionRows = await db.query<{ payload: unknown }>(
    "select payload from paper_position order by updated_at asc",
  );
  const memoryRows = await db.query<{ payload: unknown }>("select payload from token_memory");
  const queueRows = await db.query<{ payload: unknown }>(
    "select payload from trade_queue order by created_at asc",
  );
  return {
    account,
    positions: positionRows.map((row) => normalizePosition(asJson<PaperPosition>(row.payload))),
    profiles: memoryRows.map((row) => normalizeProfile(asJson<TokenProfile>(row.payload))),
    queue: queueRows.map((row) => asJson<QueuedProposal>(row.payload)),
  };
}

export async function loadSnapshot(): Promise<DeskView | null> {
  const sql = await getSql();
  const rows = await sql.query<{ payload: unknown; updated_at: string | Date }>(
    "select payload, updated_at from desk_snapshot where id = $1",
    ["latest"],
  );
  if (!rows[0]) return null;
  return asJson<DeskView>(rows[0].payload);
}

export async function saveCycle(
  book: Book,
  view: DeskView,
  runtime?: RuntimeSnapshot,
  sql?: Sql,
): Promise<void> {
  const db = sql ?? (await getSql());
  await db.transaction(async (tx) => {
    await writeCycle(tx, book, view, runtime);
  });
}

async function writeCycle(sql: Sql, book: Book, view: DeskView, runtime?: RuntimeSnapshot): Promise<void> {
  const nowIso = view.generatedAt;
  await sql.query(
    `insert into paper_account (id, cash, realized_pnl, peak_equity, halted, halt_reason, fees_paid, updated_at)
     values ('primary', $1, $2, $3, $4, $5, $6, $7)
     on conflict (id) do update set
       cash = excluded.cash,
       realized_pnl = excluded.realized_pnl,
       peak_equity = excluded.peak_equity,
       halted = excluded.halted,
       halt_reason = excluded.halt_reason,
       fees_paid = excluded.fees_paid,
       updated_at = excluded.updated_at`,
    [
      book.account.cash,
      book.account.realizedPnl,
      book.account.peakEquity,
      book.account.halted,
      book.account.haltReason,
      book.account.feesPaid,
      nowIso,
    ],
  );
  for (const position of book.positions) {
    await sql.query(
      `insert into paper_position (id, symbol, state, payload, updated_at)
       values ($1, $2, $3, $4::jsonb, $5)
       on conflict (id) do update set symbol = excluded.symbol, state = excluded.state, payload = excluded.payload, updated_at = excluded.updated_at`,
      [position.id, position.symbol, position.state, JSON.stringify(position), nowIso],
    );
  }
  await sql.query("delete from trade_queue");
  for (const item of book.queue) {
    await sql.query(
      `insert into trade_queue (id, symbol, status, payload, created_at) values ($1, $2, $3, $4::jsonb, $5)`,
      [item.id, item.symbol, item.status, JSON.stringify(item), item.createdAt],
    );
  }
  for (const profile of book.profiles) {
    await sql.query(
      `insert into token_memory (symbol, payload, updated_at) values ($1, $2::jsonb, $3)
       on conflict (symbol) do update set payload = excluded.payload, updated_at = excluded.updated_at`,
      [profile.symbol, JSON.stringify(profile), nowIso],
    );
  }
  const reports: [string, unknown][] = [
    ["sentiment", view.sentiment],
    ["rotation", { weakening: view.shifts, relativeStrength: view.relativeStrength }],
    ["scanner", view.topThree],
    ["auditor", view.selection],
    ["technical", view.technical],
    ["execution", view.proposal],
    ["risk", view.risk],
    ["memory", view.memory],
  ];
  for (const [agent, payload] of reports) {
    await sql.query(
      `insert into agent_report (id, cycle_at, agent, payload) values ($1, $2, $3, $4::jsonb)`,
      [`${agent}-${Date.parse(nowIso)}-${Math.random().toString(36).slice(2, 7)}`, nowIso, agent, JSON.stringify(payload)],
    );
  }
  await sql.query(
    `insert into audit_event (id, kind, symbol, payload, created_at) values ($1, $2, $3, $4::jsonb, $5)`,
    [
      `cycle-${Date.parse(nowIso)}-${Math.random().toString(36).slice(2, 7)}`,
      "cycle",
      view.selection?.symbol ?? null,
      JSON.stringify({
        risk: view.risk?.outcome ?? null,
        disagreements: view.disagreements,
        warnings: view.health.warnings,
      }),
      nowIso,
    ],
  );
  await sql.query(
    `insert into desk_snapshot (id, payload, updated_at) values ('latest', $1::jsonb, $2)
     on conflict (id) do update set payload = excluded.payload, updated_at = excluded.updated_at`,
    [JSON.stringify(view), nowIso],
  );
  await sql.query("delete from agent_report where cycle_at < now() - interval '2 days'");
  await sql.query("delete from audit_event where created_at < now() - interval '2 days'");
  if (runtime) await writeRuntime(sql, runtime, nowIso);
}

export async function clearHaltFlag(): Promise<void> {
  const sql = await getSql();
  await sql.query(
    "update paper_account set halted = false, halt_reason = null, updated_at = now() where id = 'primary'",
  );
}

async function writeRuntime(sql: Sql, runtime: RuntimeSnapshot, nowIso: string): Promise<void> {
  await sql.query(
    `insert into desk_runtime (
       id, heartbeat_at, last_management_at, last_discovery_at, last_ticker_at, last_candle_at,
       recovery_ok, entries_blocked, cycle_status, owner, detail
     ) values ('primary', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (id) do update set
       heartbeat_at = excluded.heartbeat_at,
       last_management_at = coalesce(excluded.last_management_at, desk_runtime.last_management_at),
       last_discovery_at = coalesce(excluded.last_discovery_at, desk_runtime.last_discovery_at),
       last_ticker_at = coalesce(excluded.last_ticker_at, desk_runtime.last_ticker_at),
       last_candle_at = coalesce(excluded.last_candle_at, desk_runtime.last_candle_at),
       recovery_ok = excluded.recovery_ok,
       entries_blocked = excluded.entries_blocked,
       cycle_status = excluded.cycle_status,
       owner = coalesce(excluded.owner, desk_runtime.owner),
       detail = excluded.detail`,
    [
      runtime.heartbeatAt ?? nowIso,
      runtime.lastManagementAt,
      runtime.lastDiscoveryAt,
      runtime.lastTickerAt,
      runtime.lastCandleAt,
      runtime.recoveryOk,
      runtime.entriesBlocked,
      runtime.cycleStatus,
      runtime.owner,
      runtime.detail,
    ],
  );
}

export async function loadRuntime(sql?: Sql): Promise<RuntimeSnapshot> {
  const db = sql ?? (await getSql());
  const rows = await db.query<{
    heartbeat_at: string | Date | null;
    last_management_at: string | Date | null;
    last_discovery_at: string | Date | null;
    last_ticker_at: string | Date | null;
    last_candle_at: string | Date | null;
    recovery_ok: boolean;
    entries_blocked: boolean;
    cycle_status: string;
    owner: string | null;
    detail: string | null;
  }>("select * from desk_runtime where id = 'primary'");
  const row = rows[0];
  if (!row) return emptyRuntime();
  return {
    recoveryOk: Boolean(row.recovery_ok),
    entriesBlocked: Boolean(row.entries_blocked),
    heartbeatAt: iso(row.heartbeat_at),
    lastManagementAt: iso(row.last_management_at),
    lastDiscoveryAt: iso(row.last_discovery_at),
    lastTickerAt: iso(row.last_ticker_at),
    lastCandleAt: iso(row.last_candle_at),
    cycleStatus: row.cycle_status,
    detail: row.detail,
    owner: row.owner,
  };
}

export async function loadMarketPublication(sql?: Sql): Promise<MarketPublicationRow | null> {
  const db = sql ?? (await getSql());
  const rows = await db.query<{
    market_state: string | null;
    market_tick_at: string | Date | null;
    market_error: string | null;
    market_reported_at: string | Date | null;
  }>(
    "select market_state, market_tick_at, market_error, market_reported_at from desk_runtime where id = 'primary'",
  );
  const row = rows[0];
  if (!row) return null;
  return {
    state: row.market_state,
    tickAt: iso(row.market_tick_at),
    error: row.market_error,
    reportedAt: iso(row.market_reported_at),
  };
}

export async function writeMarketPublication(
  row: { state: string; tickAt: string | null; error: string | null },
  sql?: Sql,
): Promise<void> {
  const db = sql ?? (await getSql());
  await db.query(
    `insert into desk_runtime (
       id, recovery_ok, entries_blocked, cycle_status, market_state, market_tick_at, market_error, market_reported_at
     ) values ('primary', false, true, 'starting', $1, $2, $3, now())
     on conflict (id) do update set
       market_state = excluded.market_state,
       market_tick_at = excluded.market_tick_at,
       market_error = excluded.market_error,
       market_reported_at = now()`,
    [row.state, row.tickAt, row.error],
  );
}

export type LeaseClaim = { granted: true; epoch: number } | { granted: false; epoch: null };

export async function claimWorkerLease(owner: string, ttlMs: number, sql?: Sql): Promise<LeaseClaim> {
  const db = sql ?? (await getSql());
  const rows = await db.query<{ lease_epoch: number | string }>(
    `insert into desk_runtime (id, owner, lease_until, cycle_status, recovery_ok, entries_blocked, heartbeat_at, lease_epoch)
     values ('primary', $1, now() + ($2::int * interval '1 millisecond'), 'leased', false, true, now(), 1)
     on conflict (id) do update set
       owner = excluded.owner,
       lease_until = excluded.lease_until,
       heartbeat_at = now(),
       lease_epoch = case
         when desk_runtime.owner = excluded.owner then desk_runtime.lease_epoch
         else desk_runtime.lease_epoch + 1
       end
     where desk_runtime.lease_until is null
        or desk_runtime.lease_until < now()
        or desk_runtime.owner = excluded.owner
     returning lease_epoch`,
    [owner, ttlMs],
  );
  const epoch = Number(rows[0]?.lease_epoch);
  if (!rows[0] || !Number.isFinite(epoch)) return { granted: false, epoch: null };
  return { granted: true, epoch };
}

export async function renewWorkerLease(owner: string, epoch: number, ttlMs: number, sql?: Sql): Promise<boolean> {
  const db = sql ?? (await getSql());
  const rows = await db.query<{ lease_epoch: number | string }>(
    `update desk_runtime
     set lease_until = now() + ($3::int * interval '1 millisecond'), heartbeat_at = now()
     where id = 'primary' and owner = $1 and lease_epoch = $2
     returning lease_epoch`,
    [owner, epoch, ttlMs],
  );
  return rows.length > 0;
}

export async function releaseWorkerLease(owner: string, sql?: Sql): Promise<void> {
  const db = sql ?? (await getSql());
  await db.query(
    `update desk_runtime set lease_until = now(), cycle_status = 'stopped', owner = null
     where id = 'primary' and owner = $1`,
    [owner],
  );
}

function iso(value: string | Date | null): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
}

function normalizePosition(raw: PaperPosition): PaperPosition {
  const fees = Number(raw.fees ?? 0);
  const state = raw.state === "UNVERIFIED" || raw.state === "CLOSED" ? raw.state : "OPEN";
  return {
    ...raw,
    state,
    originalQty: raw.originalQty ?? raw.qty,
    partialCloses: raw.partialCloses ?? 0,
    entryFeesRemaining: raw.entryFeesRemaining ?? fees,
    entrySlipRemaining: raw.entrySlipRemaining ?? 0,
    slippagePaid: raw.slippagePaid ?? 0,
    slippageBps: raw.slippageBps ?? 0,
    feeBps: raw.feeBps ?? 5,
  };
}

function normalizeProfile(raw: TokenProfile): TokenProfile {
  return {
    ...raw,
    partialCloses: raw.partialCloses ?? 0,
    feesPaid: raw.feesPaid ?? 0,
    slippagePaid: raw.slippagePaid ?? 0,
    notes: raw.notes ?? [],
  };
}
