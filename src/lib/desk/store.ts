import { getSql } from "@/lib/db";
import { freshAccount } from "./paper.ts";
import type { Book } from "./orchestrate.ts";
import type { Account, DeskView, PaperPosition, QueuedProposal, TokenProfile } from "./types.ts";

function asJson<T>(value: unknown): T {
  if (typeof value === "string") return JSON.parse(value) as T;
  return value as T;
}

export async function loadBook(startingEquity: number): Promise<Book> {
  const sql = await getSql();
  const accounts = await sql.query<{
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
  const positionRows = await sql.query<{ payload: unknown }>(
    "select payload from paper_position order by updated_at asc",
  );
  const memoryRows = await sql.query<{ payload: unknown }>("select payload from token_memory");
  const queueRows = await sql.query<{ payload: unknown }>(
    "select payload from trade_queue order by created_at asc",
  );
  return {
    account,
    positions: positionRows.map((row) => asJson<PaperPosition>(row.payload)),
    profiles: memoryRows.map((row) => asJson<TokenProfile>(row.payload)),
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

export async function saveCycle(book: Book, view: DeskView): Promise<void> {
  const sql = await getSql();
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
}

export async function clearHaltFlag(): Promise<void> {
  const sql = await getSql();
  await sql.query(
    "update paper_account set halted = false, halt_reason = null, updated_at = now() where id = 'primary'",
  );
}
