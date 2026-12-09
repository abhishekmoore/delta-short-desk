import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { applyPendingMigrations } from "../../../scripts/apply-pending-migrations.mjs";
import { pendingMigrations } from "../../../scripts/migration-plan.mjs";
import type { Sql } from "../db.ts";
import { syncAdministrator } from "./admin-sync.ts";

const root = path.resolve(import.meta.dirname, "../../..");
const migrationsDir = path.join(root, "migrations");
const HASH_A = `${"a".repeat(32)}:${"b".repeat(128)}`;
const HASH_B = `${"c".repeat(32)}:${"d".repeat(128)}`;
const ADMIN = "admin@shortline.test";

type Queryable = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  exec?: (text: string) => Promise<unknown>;
  transaction?: (fn: (tx: Queryable) => Promise<unknown>) => Promise<unknown>;
};

function asSql(handle: Queryable): Sql {
  const run = async (text: string, params: unknown[] = []) => {
    const result = await handle.query(text, params);
    return result.rows;
  };
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = strings[0] ?? "";
    for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1] ?? ""}`;
    return run(text, values);
  }) as Sql;
  sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    run(text, params) as Promise<T[]>;
  sql.transaction = async (fn) => {
    if (!handle.transaction) return fn(sql);
    return handle.transaction(async (tx) => fn(asSql(tx))) as Promise<never>;
  };
  return sql;
}

function tracing(inner: Sql): { sql: Sql; texts: string[] } {
  const texts: string[] = [];
  const wrap = (base: Sql): Sql => {
    const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      texts.push(strings.join(" "));
      return base(strings, ...values);
    }) as Sql;
    sql.query = async (text, params) => {
      texts.push(text);
      return base.query(text, params);
    };
    sql.transaction = (fn) => base.transaction(async (tx) => fn(wrap(tx)));
    return sql;
  };
  return { sql: wrap(inner), texts };
}

async function snapshot(db: PGlite): Promise<Record<string, unknown>[]> {
  const tables = [
    "desk_snapshot",
    "paper_account",
    "paper_position",
    "token_memory",
    "trade_queue",
    "audit_event",
    "agent_report",
    "desk_runtime",
    "live_trial",
    "live_audit",
  ];
  const rows: Record<string, unknown>[] = [];
  for (const table of tables) {
    const result = await db.query(`select * from ${table} order by 1`);
    rows.push({ table, rows: result.rows });
  }
  return rows;
}

describe("existing production database", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "shortline-auth-"));
  const db = new PGlite({ dataDir: dir });

  after(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("applies auth and the lease epoch after 0005 and keeps the book", async () => {
    await db.waitReady;
    await db.exec(
      "create table if not exists _migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    for (const name of [
      "0002_shortline.sql",
      "0003_shortline_reliability.sql",
      "0004_shortline_live.sql",
      "0005_shortline_live_total.sql",
    ]) {
      await db.exec(readFileSync(path.join(migrationsDir, name), "utf8"));
      await db.query("insert into _migrations (name) values ($1)", [name]);
    }
    const authSql = readFileSync(path.join(migrationsDir, "0001_auth.sql"), "utf8").replace(/--.*$/gm, "");
    assert.equal(authSql, readFileSync(path.join(migrationsDir, "auth", "0001_auth.sql"), "utf8").replace(/--.*$/gm, ""));
    assert.doesNotMatch(authSql, /^\s*(drop|truncate|delete|update|alter)\b/im);

    await db.exec(`
      insert into desk_snapshot (id, payload) values ('current', '{"equity":10}');
      insert into paper_account (id, cash, realized_pnl, peak_equity, fees_paid) values ('book', 12345, -3, 13000, 2);
      insert into paper_position (id, symbol, state, payload) values ('pos-1', 'BTCUSD', 'OPEN', '{"qty":1}');
      insert into token_memory (symbol, payload) values ('BTCUSD', '{"squeezes":1}');
      insert into trade_queue (id, symbol, status, payload) values ('q1', 'ETHUSD', 'queued', '{}');
      insert into audit_event (id, kind, symbol, payload) values ('aud-1', 'reject', 'ETHUSD', '{"why":"cap"}');
      insert into agent_report (id, cycle_at, agent, payload) values ('rep-1', '2026-12-07T00:00:00Z', 'risk', '{}');
      insert into desk_runtime (id, recovery_ok, entries_blocked, cycle_status, owner)
        values ('runtime', true, false, 'idle', 'vps-1');
      insert into live_trial (id, armed_at, expires_at, armed_available_inr, armed_total_inr)
        values ('trial-1', '2026-12-07T00:00:00Z', '2026-12-07T01:00:00Z', 1000, 250000);
      insert into live_audit (id, at, kind, payload) values ('live-1', '2026-12-07T00:00:00Z', 'arm', '{"ok":true}');
    `);
    const before = await snapshot(db);
    const pending = pendingMigrations(readdirSync(migrationsDir), [
      "0002_shortline.sql",
      "0003_shortline_reliability.sql",
      "0004_shortline_live.sql",
      "0005_shortline_live_total.sql",
    ]);
    assert.deepEqual(pending.map((item) => item.name), [
      "0001_auth.sql",
      "0006_shortline_lease_epoch.sql",
      "0007_shortline_market_status.sql",
    ]);

    const adapter = {
      query: (text: string, params?: unknown[]) => db.query(text, params),
      transaction: (fn: (tx: { exec: (text: string) => Promise<unknown>; query: (text: string, params?: unknown[]) => Promise<unknown> }) => Promise<void>) =>
        db.transaction(async (tx) => {
          await fn({
            exec: (text) => tx.exec(text),
            query: (text, params) => tx.query(text, params),
          });
        }),
    };
    const first = await applyPendingMigrations(migrationsDir, adapter);
    assert.deepEqual(first, [
      "0001_auth.sql",
      "0006_shortline_lease_epoch.sql",
      "0007_shortline_market_status.sql",
    ]);
    const migrated = await snapshot(db);
    assert.deepEqual(
      migrated.map((entry) =>
        entry.table === "desk_runtime"
          ? {
              ...entry,
              rows: (entry.rows as Record<string, unknown>[]).map(
                ({
                  lease_epoch: _epoch,
                  market_state: _state,
                  market_tick_at: _tick,
                  market_error: _error,
                  market_reported_at: _reported,
                  ...row
                }) => row,
              ),
            }
          : entry,
      ),
      before,
    );
    const runtime = (migrated.find((entry) => entry.table === "desk_runtime")?.rows as Record<string, unknown>[] | undefined)?.[0];
    assert.equal(Number(runtime?.lease_epoch), 0);
    assert.equal(runtime?.market_state, null);
    assert.equal(runtime?.market_tick_at, null);
    assert.equal(runtime?.market_error, null);
    assert.equal(runtime?.market_reported_at, null);
    const second = await applyPendingMigrations(migrationsDir, adapter);
    assert.deepEqual(second, []);
    await db.exec(authSql);
    assert.deepEqual(await snapshot(db), migrated);

    await db.exec(`
      insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
        values ('other', 'Other', 'other@shortline.test', true, '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z');
      insert into "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
        values ('sess-other', '2026-12-08T00:00:00Z', 'other-token', '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z', 'other');
    `);
    const traced = tracing(asSql(db as unknown as Queryable));
    const created = await syncAdministrator(traced.sql, { email: ADMIN, passwordHash: HASH_A });
    assert.deepEqual(created, { removedUsers: 1, outcome: "created" });
    assert.deepEqual(await snapshot(db), migrated);
    const users = await db.query(`select "email" from "user" order by "email"`);
    assert.deepEqual(users.rows, [{ email: ADMIN }]);
    const otherSessions = await db.query(`select "id" from "session" where "userId" = 'other'`);
    assert.equal(otherSessions.rows.length, 0);
    assert.equal(traced.texts.some((text) => /paper_|live_|desk_|audit_event|token_memory|trade_queue|agent_report/i.test(text)), false);

    await db.exec(`
      insert into "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
        values ('sess-admin', '2026-12-08T00:00:00Z', 'admin-token', '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z',
          (select "id" from "user" where "email" = '${ADMIN}'));
    `);
    const restart = await syncAdministrator(asSql(db as unknown as Queryable), {
      email: ADMIN,
      passwordHash: HASH_A,
    });
    assert.deepEqual(restart, { removedUsers: 0, outcome: "unchanged" });
    const kept = await db.query(`select "token" from "session"`);
    assert.deepEqual(kept.rows, [{ token: "admin-token" }]);
    assert.deepEqual(await snapshot(db), migrated);

    const rotated = await syncAdministrator(asSql(db as unknown as Queryable), {
      email: ADMIN,
      passwordHash: HASH_B,
    });
    assert.deepEqual(rotated, { removedUsers: 0, outcome: "updated" });
    const afterRotate = await db.query(`select "token" from "session"`);
    assert.equal(afterRotate.rows.length, 0);
    const stored = await db.query<Record<string, unknown>>(`select "password" from "account"`);
    assert.equal(stored.rows[0]?.password, HASH_B);
    assert.deepEqual(await snapshot(db), migrated);
    const book = await db.query<Record<string, unknown>>("select cash, realized_pnl from paper_account");
    assert.equal(Number(book.rows[0]?.cash), 12345);
    assert.equal(Number(book.rows[0]?.realized_pnl), -3);
    const trial = await db.query<Record<string, unknown>>("select armed_total_inr from live_trial");
    assert.equal(Number(trial.rows[0]?.armed_total_inr), 250000);
  });

  it("does not name Shortline tables, and the worker does not use the HTTP guard", () => {
    const sync = readFileSync(path.join(root, "src/lib/auth/admin-sync.ts"), "utf8");
    for (const table of [
      "paper_account",
      "paper_position",
      "audit_event",
      "live_trial",
      "live_audit",
      "desk_runtime",
      "desk_snapshot",
      "token_memory",
      "trade_queue",
      "agent_report",
    ]) {
      assert.equal(sync.includes(table), false, table);
    }
    assert.match(sync, /sql\.transaction/);
    const worker = readFileSync(path.join(root, "src/lib/desk/worker.server.ts"), "utf8");
    assert.match(worker, /cycle\.server\.ts/);
    assert.match(worker, /void import\("\.\.\/auth\/admin-bootstrap\.server\.ts"\)/);
    assert.doesNotMatch(worker, /protectDesk|armLiveTrial|killLiveTrial/);
    const login = readFileSync(path.join(root, "src/components/desk/admin-login.tsx"), "utf8");
    assert.doesNotMatch(login, /SHORTLINE_ADMIN_PASSWORD|BETTER_AUTH_SECRET|PASSWORD_HASH/);
  });
});
