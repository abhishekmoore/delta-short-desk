/**
 * Real PostgreSQL sessions through node-postgres. Two transactions mean two
 * connections. These tests do not use PGLite, the process-local live lock, or
 * an injected memory trial. They do not call Delta Exchange.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Pool, type PoolClient } from "pg";
import type { Sql } from "../db.ts";
import { ARM_PHRASE, KILL_PHRASE, PAPER_PHRASE, type TrialRow } from "./live/gate.ts";
import { armLiveTrial, killLiveTrial, returnToPaper, type LivePanel } from "./live/control.ts";
import {
  commitTrialTransition,
  loadTrial,
  type LeaseExpectation,
  type TrialTransition,
  type TransitionHooks,
} from "./live/persist.ts";
import { currentLeaseEpoch, noteLeaseEpoch, peekDeskMonitor, setDeskMonitor } from "./live/authority.ts";
import type { LiveExchange } from "./live/session.ts";

const PORT = 54329;
const DB_NAME = "shortline_gate3";
const OLD_LEASE = "2020-01-01T00:00:00.000Z";
const NONE: LeaseExpectation = { required: false };

let pool: Pool;
let sql: Sql;
let databaseUrl = "";

function defer() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (open: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(open);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function splitSql(text: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (ch === "'" && text[i - 1] !== "\\") quote = !quote;
    if (ch === ";" && !quote) {
      if (current.trim()) out.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function pgBin(name: string): string | null {
  const roots = ["/tmp/pgroot/usr/lib/postgresql/15/bin", "/usr/lib/postgresql/15/bin", "/usr/lib/postgresql/16/bin"];
  for (const root of roots) {
    const candidate = path.join(root, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function ensureFakeUid(): void {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) return;
  if (existsSync("/tmp/libfakeuid.so")) return;
  const source = `#define _GNU_SOURCE
#include <dlfcn.h>
#include <sys/stat.h>
#include <unistd.h>
static const uid_t FAKE = 65534;
uid_t getuid(void) { return FAKE; }
uid_t geteuid(void) { return FAKE; }
uid_t getgid(void) { return FAKE; }
uid_t getegid(void) { return FAKE; }
int chown(const char *p, uid_t u, gid_t g) { (void)p; (void)u; (void)g; return 0; }
int lchown(const char *p, uid_t u, gid_t g) { (void)p; (void)u; (void)g; return 0; }
int fchown(int fd, uid_t u, gid_t g) { (void)fd; (void)u; (void)g; return 0; }
static void fix(struct stat *st) { if (st) { st->st_uid = FAKE; st->st_gid = FAKE; } }
int stat(const char *p, struct stat *st) { int (*r)(const char *, struct stat *) = dlsym(RTLD_NEXT, "stat"); int c = r(p, st); if (c == 0) fix(st); return c; }
int lstat(const char *p, struct stat *st) { int (*r)(const char *, struct stat *) = dlsym(RTLD_NEXT, "lstat"); int c = r(p, st); if (c == 0) fix(st); return c; }
int fstat(int fd, struct stat *st) { int (*r)(int, struct stat *) = dlsym(RTLD_NEXT, "fstat"); int c = r(fd, st); if (c == 0) fix(st); return c; }
int __xstat(int v, const char *p, struct stat *st) { int (*r)(int, const char *, struct stat *) = dlsym(RTLD_NEXT, "__xstat"); int c = r(v, p, st); if (c == 0) fix(st); return c; }
int __lxstat(int v, const char *p, struct stat *st) { int (*r)(int, const char *, struct stat *) = dlsym(RTLD_NEXT, "__lxstat"); int c = r(v, p, st); if (c == 0) fix(st); return c; }
int __fxstat(int v, int fd, struct stat *st) { int (*r)(int, int, struct stat *) = dlsym(RTLD_NEXT, "__fxstat"); int c = r(v, fd, st); if (c == 0) fix(st); return c; }
`;
  writeFileSync("/tmp/fakeuid.c", source);
  const compiled = spawnSync("gcc", ["-shared", "-fPIC", "-O2", "-o", "/tmp/libfakeuid.so", "/tmp/fakeuid.c", "-ldl"], {
    encoding: "utf8",
  });
  if (compiled.status !== 0) {
    throw new Error(`Could not compile a non-root shim for PostgreSQL: ${compiled.stderr}`);
  }
}

function pgEnv(): NodeJS.ProcessEnv {
  const lib = "/tmp/pgroot/usr/lib/x86_64-linux-gnu";
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (existsSync(lib)) env.LD_LIBRARY_PATH = `${lib}${env.LD_LIBRARY_PATH ? `:${env.LD_LIBRARY_PATH}` : ""}`;
  if (typeof process.getuid === "function" && process.getuid() === 0 && existsSync("/tmp/libfakeuid.so")) {
    env.LD_PRELOAD = "/tmp/libfakeuid.so";
  }
  return env;
}

function startCluster(): void {
  const initdb = pgBin("initdb");
  const pgCtl = pgBin("pg_ctl");
  const postgres = pgBin("postgres");
  if (!initdb || !pgCtl || !postgres) {
    throw new Error(
      "PostgreSQL is not available for multi-connection tests. Set SHORTLINE_GATE3_PG_URL. PGLite is not a substitute.",
    );
  }
  ensureFakeUid();
  const dataDir = "/tmp/shortline-gate3-pg";
  const socketDir = "/tmp/shortline-gate3-sock";
  mkdirSync(socketDir, { recursive: true });
  const env = pgEnv();
  if (!existsSync(path.join(dataDir, "PG_VERSION"))) {
    mkdirSync(dataDir, { recursive: true });
    const init = spawnSync(initdb, ["-D", dataDir, "--username=shortline", "--auth=trust", "--no-instructions"], {
      env,
      encoding: "utf8",
    });
    if (init.status !== 0) throw new Error(`initdb failed: ${init.stderr || init.stdout}`);
  }
  const started = spawnSync(
    pgCtl,
    ["-D", dataDir, "-l", "/tmp/shortline-gate3.log", "-w", "-o", `-p ${PORT} -k ${socketDir} -c listen_addresses=127.0.0.1`, "start"],
    { env, encoding: "utf8" },
  );
  if (started.status !== 0) throw new Error(`pg_ctl start failed: ${started.stderr || started.stdout}`);
}

async function ensureDatabase(): Promise<string> {
  const fromEnv = process.env.SHORTLINE_GATE3_PG_URL?.trim();
  if (fromEnv) return fromEnv;
  if (!(await portOpen(PORT))) startCluster();
  const admin = new Pool({
    host: "127.0.0.1",
    port: PORT,
    user: "shortline",
    database: "postgres",
    connectionTimeoutMillis: 4000,
  });
  try {
    const existing = await admin.query<{ datname: string }>("select datname from pg_database where datname = $1", [DB_NAME]);
    if (existing.rows.length === 0) await admin.query(`create database ${DB_NAME}`);
  } finally {
    await admin.end();
  }
  return `postgres://shortline@127.0.0.1:${PORT}/${DB_NAME}`;
}

function clientSql(client: PoolClient): Sql {
  const run = async (text: string, params: unknown[] = []) => {
    const result = await client.query(text, params);
    return result.rows as Record<string, unknown>[];
  };
  const handle = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = strings[0] ?? "";
    for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1] ?? ""}`;
    return run(text, values);
  }) as Sql;
  handle.query = (text, params = []) => run(text, params) as Promise<never>;
  handle.transaction = async (fn) => fn(handle);
  return handle;
}

function poolSql(target: Pool): Sql {
  const run = async (text: string, params: unknown[] = []) => {
    const result = await target.query(text, params);
    return result.rows as Record<string, unknown>[];
  };
  const handle = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = strings[0] ?? "";
    for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1] ?? ""}`;
    return run(text, values);
  }) as Sql;
  handle.query = (text, params = []) => run(text, params) as Promise<never>;
  handle.transaction = async (fn) => {
    const client = await target.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(clientSql(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Keep the original error when the connection is already dead.
      }
      throw error;
    } finally {
      client.release();
    }
  };
  return handle;
}

async function applyMigrations(target: Pool): Promise<void> {
  const root = path.resolve(import.meta.dirname, "../../..");
  const client = await target.connect();
  try {
    for (const name of [
      "0002_shortline.sql",
      "0003_shortline_reliability.sql",
      "0004_shortline_live.sql",
      "0005_shortline_live_total.sql",
      "0006_shortline_lease_epoch.sql",
    ]) {
      const text = readFileSync(path.join(root, "migrations", name), "utf8");
      for (const statement of splitSql(text)) await client.query(statement);
    }
  } finally {
    client.release();
  }
}

function row(patch: Partial<TrialRow> = {}): TrialRow {
  const armedAt = Date.parse("2026-12-08T08:00:00.000Z");
  return {
    id: "current",
    armedAt,
    expiresAt: armedAt + 60 * 60 * 1000,
    killedAt: null,
    releasedAt: null,
    armedAvailableInr: 80,
    armedTotalInr: 90,
    ...patch,
  };
}

async function seedTrial(trial: TrialRow | null): Promise<TrialRow | null> {
  await pool.query("delete from live_trial where id = 'current'");
  if (!trial) return null;
  await pool.query(
    `insert into live_trial (id, armed_at, expires_at, killed_at, released_at, armed_available_inr, armed_total_inr)
     values ('current', $1, $2, $3, $4, $5, $6)`,
    [
      new Date(trial.armedAt).toISOString(),
      new Date(trial.expiresAt).toISOString(),
      trial.killedAt == null ? null : new Date(trial.killedAt).toISOString(),
      trial.releasedAt == null ? null : new Date(trial.releasedAt).toISOString(),
      trial.armedAvailableInr,
      trial.armedTotalInr,
    ],
  );
  return loadTrial(sql);
}

async function seedLease(owner: string, epoch: number, until = OLD_LEASE): Promise<void> {
  await pool.query(
    `insert into desk_runtime (id, owner, lease_until, cycle_status, recovery_ok, entries_blocked, heartbeat_at, lease_epoch)
     values ('primary', $1, $2, 'leased', false, true, $2, $3)
     on conflict (id) do update set
       owner = excluded.owner,
       lease_until = excluded.lease_until,
       heartbeat_at = excluded.heartbeat_at,
       lease_epoch = excluded.lease_epoch,
       cycle_status = excluded.cycle_status`,
    [owner, until, epoch],
  );
}

async function readLease(): Promise<{ owner: string | null; epoch: number; until: number | null }> {
  const result = await pool.query<{ owner: string | null; lease_epoch: string | number; lease_until: Date | string | null }>(
    "select owner, lease_epoch, lease_until from desk_runtime where id = 'primary'",
  );
  const found = result.rows[0];
  if (!found) return { owner: null, epoch: Number.NaN, until: null };
  return {
    owner: found.owner,
    epoch: Number(found.lease_epoch),
    until: found.lease_until == null ? null : new Date(found.lease_until).getTime(),
  };
}

function owned(owner: string, epoch: number): LeaseExpectation {
  return { required: true, owner, epoch, ttlMs: 60_000 };
}

async function commit(
  transition: TrialTransition,
  lease: LeaseExpectation = NONE,
  hooks?: TransitionHooks,
): Promise<TrialRow> {
  return commitTrialTransition(transition, lease, hooks, sql);
}

before(async () => {
  databaseUrl = await ensureDatabase();
  pool = new Pool({ connectionString: databaseUrl, max: 4, connectionTimeoutMillis: 4000 });
  sql = poolSql(pool);
  await applyMigrations(pool);
});

after(async () => {
  await pool?.end();
});

beforeEach(async () => {
  await pool.query("delete from live_trial where id = 'current'");
  await pool.query("delete from desk_runtime where id = 'primary'");
});

test("two concurrent arms on different connections commit one trial", async () => {
  const now = Date.parse("2026-12-08T12:00:00.000Z");
  const first = row({ armedAt: now, expiresAt: now + 60 * 60 * 1000, armedAvailableInr: 111, armedTotalInr: 211 });
  const second = row({ armedAt: now + 5, expiresAt: now + 60 * 60 * 1000 + 5, armedAvailableInr: 222, armedTotalInr: 322 });
  const settled = await Promise.allSettled([
    commit({ kind: "arm", expected: null, next: first, now }),
    commit({ kind: "arm", expected: null, next: second, now }),
  ]);
  const saved = settled.filter((item) => item.status === "fulfilled");
  const refused = settled.filter((item) => item.status === "rejected");
  assert.equal(saved.length, 1);
  assert.equal(refused.length, 1);
  assert.match(String((refused[0] as PromiseRejectedResult).reason), /The trial changed during arm/);
  const stored = await loadTrial(sql);
  const winner = (saved[0] as PromiseFulfilledResult<TrialRow>).value;
  assert.deepEqual(stored, winner);
  assert.equal(stored?.killedAt, null);
  assert.equal(stored?.releasedAt, null);
  const count = await pool.query<{ n: string }>("select count(*)::text as n from live_trial");
  assert.equal(count.rows[0]?.n, "1");
});

test("an arm already inside a transaction cannot clear a kill committed by the other connection", async () => {
  const seeded = await seedTrial(row({ expiresAt: Date.parse("2026-12-08T07:00:00.000Z") }));
  if (!seeded) throw new Error("seed missing");
  const killAt = Date.parse("2026-12-08T12:10:00.000Z");
  const entered = defer();
  const hold = defer();
  const arming = commit(
    {
      kind: "arm",
      expected: seeded,
      next: row({ armedAt: killAt, expiresAt: killAt + 60 * 60 * 1000, armedAvailableInr: 500, armedTotalInr: 700 }),
      now: killAt,
    },
    NONE,
    {
      beforeLock: async () => {
        entered.resolve();
        await hold.promise;
      },
    },
  );
  await entered.promise;
  const killed = await commit({ kind: "kill", expected: seeded, at: killAt });
  hold.resolve();
  await assert.rejects(arming, /The trial changed during arm/);
  const stored = await loadTrial(sql);
  assert.equal(stored?.killedAt, killAt);
  assert.equal(stored?.armedAt, seeded.armedAt);
  assert.equal(stored?.releasedAt, null);
  assert.equal(killed.killedAt, killAt);
});

test("an arm already inside a transaction cannot clear a release committed by the other connection", async () => {
  const seeded = await seedTrial(row({ expiresAt: Date.parse("2026-12-08T07:00:00.000Z") }));
  if (!seeded) throw new Error("seed missing");
  const releaseAt = Date.parse("2026-12-08T12:20:00.000Z");
  const entered = defer();
  const hold = defer();
  const arming = commit(
    {
      kind: "arm",
      expected: seeded,
      next: row({ armedAt: releaseAt, expiresAt: releaseAt + 60 * 60 * 1000, armedAvailableInr: 500, armedTotalInr: 700 }),
      now: releaseAt,
    },
    NONE,
    {
      beforeLock: async () => {
        entered.resolve();
        await hold.promise;
      },
    },
  );
  await entered.promise;
  await commit({ kind: "paper", expected: seeded, at: releaseAt });
  hold.resolve();
  await assert.rejects(arming, /The trial changed during arm/);
  const stored = await loadTrial(sql);
  assert.equal(stored?.releasedAt, releaseAt);
  assert.equal(stored?.killedAt, null);
  assert.equal(stored?.armedAt, seeded.armedAt);
});

test("a return already inside a transaction cannot clear a newer kill", async () => {
  const seeded = await seedTrial(row());
  if (!seeded) throw new Error("seed missing");
  const killAt = Date.parse("2026-12-08T12:30:00.000Z");
  const entered = defer();
  const hold = defer();
  const returning = commit({ kind: "paper", expected: seeded, at: killAt + 1000 }, NONE, {
    beforeLock: async () => {
      entered.resolve();
      await hold.promise;
    },
  });
  await entered.promise;
  await commit({ kind: "kill", expected: seeded, at: killAt });
  hold.resolve();
  await assert.rejects(returning, /The trial changed during return/);
  const stored = await loadTrial(sql);
  assert.equal(stored?.killedAt, killAt);
  assert.equal(stored?.releasedAt, null);
});

test("a kill already inside a transaction cannot clear a newer release", async () => {
  const seeded = await seedTrial(row());
  if (!seeded) throw new Error("seed missing");
  const releaseAt = Date.parse("2026-12-08T12:40:00.000Z");
  const entered = defer();
  const hold = defer();
  const killing = commit({ kind: "kill", expected: seeded, at: releaseAt + 1000 }, NONE, {
    beforeLock: async () => {
      entered.resolve();
      await hold.promise;
    },
  });
  await entered.promise;
  await commit({ kind: "paper", expected: seeded, at: releaseAt });
  hold.resolve();
  await assert.rejects(killing, /The trial changed during kill/);
  const stored = await loadTrial(sql);
  assert.equal(stored?.releasedAt, releaseAt);
  assert.equal(stored?.killedAt, null);
});

test("a stale lease owner cannot arm, kill, or return", async () => {
  const seeded = await seedTrial(row({ expiresAt: Date.parse("2026-12-08T07:00:00.000Z") }));
  if (!seeded) throw new Error("seed missing");
  await seedLease("worker-b", 2);
  const before = await readLease();
  const now = Date.parse("2026-12-08T12:50:00.000Z");
  const stale = owned("worker-a", 1);
  await assert.rejects(
    commit(
      {
        kind: "arm",
        expected: seeded,
        next: row({ armedAt: now, expiresAt: now + 60 * 60 * 1000, armedAvailableInr: 5, armedTotalInr: 6 }),
        now,
      },
      stale,
    ),
    /Worker lease was lost/,
  );
  await assert.rejects(commit({ kind: "kill", expected: seeded, at: now }, stale), /Worker lease was lost/);
  await assert.rejects(commit({ kind: "paper", expected: seeded, at: now }, stale), /Worker lease was lost/);
  assert.deepEqual(await loadTrial(sql), seeded);
  assert.deepEqual(await readLease(), before);
});

test("a lease epoch that changes while the transaction is open rolls back every transition", async () => {
  const now = Date.parse("2026-12-08T13:00:00.000Z");
  for (const kind of ["arm", "kill", "paper"] as const) {
    const seeded = await seedTrial(row({ expiresAt: Date.parse("2026-12-08T07:00:00.000Z") }));
    if (!seeded) throw new Error("seed missing");
    await seedLease("worker-a", 1);
    const entered = defer();
    const hold = defer();
    const transition: TrialTransition =
      kind === "arm"
        ? {
            kind: "arm",
            expected: seeded,
            next: row({ armedAt: now, expiresAt: now + 60 * 60 * 1000, armedAvailableInr: 9, armedTotalInr: 10 }),
            now,
          }
        : { kind, expected: seeded, at: now };
    const pending = commit(transition, owned("worker-a", 1), {
      beforeLock: async () => {
        entered.resolve();
        await hold.promise;
      },
    });
    await entered.promise;
    await pool.query(
      "update desk_runtime set owner = 'worker-b', lease_epoch = 5, lease_until = '2030-01-01T00:00:00.000Z' where id = 'primary'",
    );
    hold.resolve();
    await assert.rejects(pending, /Worker lease was lost/);
    assert.deepEqual(await loadTrial(sql), seeded);
    const lease = await readLease();
    assert.equal(lease.owner, "worker-b");
    assert.equal(lease.epoch, 5);
    assert.equal(lease.until, Date.parse("2030-01-01T00:00:00.000Z"));
  }
});

test("a failure after the lease write rolls back both the trial and the lease", async () => {
  const seeded = await seedTrial(row());
  if (!seeded) throw new Error("seed missing");
  await seedLease("worker-a", 4);
  const before = await readLease();
  await assert.rejects(
    commit({ kind: "kill", expected: seeded, at: Date.parse("2026-12-08T13:10:00.000Z") }, owned("worker-a", 4), {
      afterLeaseWrite: async () => {
        throw new Error("boom");
      },
    }),
    /boom/,
  );
  assert.deepEqual(await loadTrial(sql), seeded);
  assert.deepEqual(await readLease(), before);
  const killed = await commit({ kind: "kill", expected: seeded, at: Date.parse("2026-12-08T13:11:00.000Z") }, owned("worker-a", 4));
  assert.equal(killed.killedAt, Date.parse("2026-12-08T13:11:00.000Z"));
  assert.equal(killed.releasedAt, null);
  assert.equal(killed.armedAt, seeded.armedAt);
  const after = await readLease();
  assert.equal(after.owner, "worker-a");
  assert.equal(after.epoch, 4);
  assert.ok(after.until != null && after.until > Date.parse(OLD_LEASE));
});

test("a stale writer cannot clear a kill latch and a release latch that are already stored", async () => {
  const killedAt = Date.parse("2026-12-08T11:00:00.000Z");
  const releasedAt = Date.parse("2026-12-08T11:05:00.000Z");
  const seeded = await seedTrial(row({ killedAt, releasedAt }));
  if (!seeded) throw new Error("seed missing");
  const stale = row({ killedAt: null, releasedAt: null });
  const now = Date.parse("2026-12-08T13:20:00.000Z");
  await assert.rejects(
    commit(
      {
        kind: "arm",
        expected: stale,
        next: row({ armedAt: now, expiresAt: now + 60 * 60 * 1000, armedAvailableInr: 1, armedTotalInr: 2 }),
        now,
      },
    ),
    /The trial changed during arm/,
  );
  await assert.rejects(commit({ kind: "kill", expected: { ...seeded, releasedAt: null }, at: now }), /The trial changed during kill/);
  await assert.rejects(commit({ kind: "paper", expected: { ...seeded, killedAt: null }, at: now }), /The trial changed during return/);
  const stored = await loadTrial(sql);
  assert.equal(stored?.killedAt, killedAt);
  assert.equal(stored?.releasedAt, releasedAt);
});

const quietPanel = async () => ({}) as LivePanel;

function goodProbe() {
  return {
    readOnly: true as const,
    suitable: true,
    reason: "Flat isolated account. No order was sent.",
    marginMode: "isolated",
    positionCount: 0,
    orderCount: 0,
    walletAvailableInr: 1000,
    walletTotalInr: 2000,
    walletUnitNote: null,
    leverage: null,
    product: null,
    host: "https://api.india.delta.exchange",
    methodsUsed: ["GET /v2/wallet/balances"],
  };
}

async function withControlEnv(run: () => Promise<void>): Promise<void> {
  const previous = {
    key: process.env.DELTA_API_KEY,
    secret: process.env.DELTA_API_SECRET,
    unlock: process.env.DESK_LIVE_UNLOCK,
    owner: process.env.SHORTLINE_LEASE_OWNER,
    dir: process.env.SHORTLINE_STATE_DIR,
    epoch: currentLeaseEpoch(),
    fetchImpl: globalThis.fetch,
  };
  process.env.DELTA_API_KEY = "test-key";
  process.env.DELTA_API_SECRET = "test-secret";
  process.env.DESK_LIVE_UNLOCK = "I_UNDERSTAND_LIVE_RISK";
  delete process.env.SHORTLINE_LEASE_OWNER;
  delete process.env.SHORTLINE_STATE_DIR;
  noteLeaseEpoch(null);
  setDeskMonitor({
    databaseUnavailable: false,
    observeOnly: false,
    authorityRevoked: false,
    auditUnsaved: false,
    phrase: null,
    manual: false,
  });
  globalThis.fetch = async () => {
    throw new Error("fetch was called");
  };
  try {
    await run();
  } finally {
    globalThis.fetch = previous.fetchImpl;
    if (previous.key == null) delete process.env.DELTA_API_KEY;
    else process.env.DELTA_API_KEY = previous.key;
    if (previous.secret == null) delete process.env.DELTA_API_SECRET;
    else process.env.DELTA_API_SECRET = previous.secret;
    if (previous.unlock == null) delete process.env.DESK_LIVE_UNLOCK;
    else process.env.DESK_LIVE_UNLOCK = previous.unlock;
    if (previous.owner == null) delete process.env.SHORTLINE_LEASE_OWNER;
    else process.env.SHORTLINE_LEASE_OWNER = previous.owner;
    if (previous.dir == null) delete process.env.SHORTLINE_STATE_DIR;
    else process.env.SHORTLINE_STATE_DIR = previous.dir;
    noteLeaseEpoch(previous.epoch);
  }
}

test("control arm loses to a kill committed on another connection and does not call the exchange", async () => {
  await withControlEnv(async () => {
    const calls: string[] = [];
    const exchange = {
      async call(request: { method: string; path: string }) {
        calls.push(`${request.method} ${request.path}`);
        throw new Error("exchange was called");
      },
    } as LiveExchange;
    const now = Date.parse("2026-12-08T14:00:00.000Z");
    const entered = defer();
    const hold = defer();
    const arming = armLiveTrial(ARM_PHRASE, now, {
      sql,
      exchange,
      panel: quietPanel,
      auditLive: async () => undefined,
      probeAccount: async () => {
        entered.resolve();
        await hold.promise;
        return goodProbe();
      },
    });
    await entered.promise;
    const killAt = now + 1000;
    const seeded = await seedTrial(
      row({
        armedAt: now - 60 * 60 * 1000,
        expiresAt: now - 1,
        killedAt: killAt,
        armedAvailableInr: 40,
        armedTotalInr: 41,
      }),
    );
    hold.resolve();
    await assert.rejects(arming, /The trial changed during arm/);
    assert.equal(calls.length, 0);
    const stored = await loadTrial(sql);
    assert.equal(stored?.killedAt, killAt);
    assert.equal(stored?.armedAt, seeded?.armedAt);
    assert.equal(stored?.armedAvailableInr, 40);
  });
});

test("control kill and return use the database transaction and do not call the exchange", async () => {
  await withControlEnv(async () => {
    const calls: string[] = [];
    const exchange = {
      async call(request: { method: string; path: string }) {
        calls.push(`${request.method} ${request.path}`);
        throw new Error("exchange was called");
      },
    } as LiveExchange;
    process.env.SHORTLINE_LEASE_OWNER = "worker-a";
    noteLeaseEpoch(4);
    await seedLease("worker-a", 4);
    const now = Date.parse("2026-12-08T15:00:00.000Z");
    await assert.rejects(
      armLiveTrial(ARM_PHRASE, now, {
        sql,
        exchange,
        panel: quietPanel,
        auditLive: async () => {
          throw new Error("audit down");
        },
        probeAccount: async () => goodProbe(),
      }),
      /audit down/,
    );
    const armed = await loadTrial(sql);
    assert.equal(armed?.armedAt, now);
    assert.equal(armed?.killedAt, null);
    assert.equal(armed?.armedAvailableInr, 1000);
    assert.equal(calls.length, 0);
    const until = (await readLease()).until;
    assert.ok(until != null && until > Date.parse(OLD_LEASE));

    noteLeaseEpoch(null);
    await assert.rejects(
      killLiveTrial(KILL_PHRASE, now + 10, {
        sql,
        panel: quietPanel,
        auditLive: async () => undefined,
      }),
      /Worker lease was lost/,
    );
    assert.equal((await loadTrial(sql))?.killedAt, null);

    noteLeaseEpoch(4);
    await seedLease("worker-b", 9);
    await assert.rejects(
      killLiveTrial(KILL_PHRASE, now + 20, { sql, panel: quietPanel, auditLive: async () => undefined }),
      /Worker lease was lost/,
    );
    assert.equal((await loadTrial(sql))?.killedAt, null);
    assert.equal((await readLease()).epoch, 9);

    await seedLease("worker-a", 4);
    await killLiveTrial(KILL_PHRASE, now + 30, {
      sql,
      panel: quietPanel,
      auditLive: async () => {
        throw new Error("audit down");
      },
    });
    assert.equal((await loadTrial(sql))?.killedAt, now + 30);
    assert.equal((await loadTrial(sql))?.armedAt, now);
    assert.equal(peekDeskMonitor().auditUnsaved, true);
    assert.match(peekDeskMonitor().phrase ?? "", /KILL LATCHED/);
    assert.equal(calls.length, 0);

    await assert.rejects(
      returnToPaper(PAPER_PHRASE, now + 40, {
        sql,
        panel: quietPanel,
        auditLive: async () => undefined,
        readExchangeBook: async () => ({ sizes: [2], orderBook: "open" }),
      }),
      /open size/,
    );
    assert.equal((await loadTrial(sql))?.releasedAt, null);
    assert.equal((await loadTrial(sql))?.killedAt, now + 30);

    await returnToPaper(PAPER_PHRASE, now + 50, {
      sql,
      panel: quietPanel,
      auditLive: async () => undefined,
      readExchangeBook: async () => ({ sizes: [], orderBook: "empty" }),
    });
    const done = await loadTrial(sql);
    assert.equal(done?.releasedAt, now + 50);
    assert.equal(done?.killedAt, now + 30);
    assert.equal(calls.length, 0);
  });
});
