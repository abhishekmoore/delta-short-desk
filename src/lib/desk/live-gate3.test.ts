/**
 * Real PostgreSQL sessions through node-postgres. Two transactions mean two
 * connections. These tests do not use PGLite, the process-local live lock, or
 * an injected memory trial. They do not call Delta Exchange.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import net from "node:net";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Pool, type PoolClient } from "pg";
import type { Sql } from "../db.ts";
import { ARM_PHRASE, KILL_PHRASE, PAPER_PHRASE, assessTrial, type TrialRow } from "./live/gate.ts";
import { armLiveTrial, killLiveTrial, returnToPaper, type LivePanel } from "./live/control.ts";
import { testingRiskPolicy } from "./live/testing-policy.ts";
import {
  commitTrialTransition,
  loadTrial,
  type LeaseExpectation,
  type TrialTransition,
  type TransitionHooks,
} from "./live/persist.ts";
import { currentLeaseEpoch, noteLeaseEpoch, peekDeskMonitor, setDeskMonitor } from "./live/authority.ts";
import type { LiveExchange } from "./live/session.ts";
import { entryAllowed, liveFollowUp, RELEASE_TOKEN_UNSAVED, releaseLeftTokenBehind } from "./live/safety.ts";
import { applyTrial, type ManagementToken } from "./live/token.ts";
import {
  acquireManagementAuthority,
  readManagementToken,
  releaseManagementAuthority,
  writeManagementToken,
} from "./live/token-store.ts";

const DB_NAME = "shortline_gate3";
const OLD_LEASE = "2020-01-01T00:00:00.000Z";
const HARNESS_OWNER = "gate3-harness";
const HARNESS_EPOCH = 1;
const MARKER = "SHORTLINE_GATE3_OWNED";

type OwnedCluster = {
  port: number;
  dataDir: string;
  socketDir: string;
  pgCtl: string;
  env: NodeJS.ProcessEnv;
  adminUrl: string;
  databaseUrl: string;
};

let pool: Pool;
let sql: Sql;
let ownedCluster: OwnedCluster | null = null;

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

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      server.close(() => resolve(port));
    });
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

async function startOwnedCluster(): Promise<OwnedCluster> {
  const initdb = pgBin("initdb");
  const pgCtl = pgBin("pg_ctl");
  const postgres = pgBin("postgres");
  if (!initdb || !pgCtl || !postgres) {
    throw new Error(
      "PostgreSQL is not available for multi-connection tests. Set SHORTLINE_GATE3_PG_URL. PGLite is not a substitute.",
    );
  }
  ensureFakeUid();
  const dataDir = mkdtempSync(path.join(tmpdir(), "shortline-gate3-"));
  const socketDir = mkdtempSync(path.join(tmpdir(), "shortline-gate3-sock-"));
  const env = pgEnv();
  const init = spawnSync(initdb, ["-D", dataDir, "--username=shortline", "--auth=trust", "--no-instructions"], {
    env,
    encoding: "utf8",
  });
  if (init.status !== 0) {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(socketDir, { recursive: true, force: true });
    throw new Error(`initdb failed: ${init.stderr || init.stdout}`);
  }
  writeFileSync(path.join(dataDir, MARKER), "owned-by-shortline-gate3-test\n");
  const port = await freePort();
  const started = spawnSync(
    pgCtl,
    ["-D", dataDir, "-l", path.join(socketDir, "server.log"), "-w", "-o", `-p ${port} -k ${socketDir} -c listen_addresses=127.0.0.1`, "start"],
    { env, encoding: "utf8" },
  );
  if (started.status !== 0) {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(socketDir, { recursive: true, force: true });
    throw new Error(`pg_ctl start failed: ${started.stderr || started.stdout}`);
  }
  return {
    port,
    dataDir,
    socketDir,
    pgCtl,
    env,
    adminUrl: `postgres://shortline@127.0.0.1:${port}/postgres`,
    databaseUrl: `postgres://shortline@127.0.0.1:${port}/${DB_NAME}`,
  };
}

/** Stops and deletes a cluster only when this process wrote its ownership marker. */
function stopOwnedCluster(cluster: OwnedCluster): void {
  const marker = path.join(cluster.dataDir, MARKER);
  if (!existsSync(marker)) return;
  spawnSync(cluster.pgCtl, ["-D", cluster.dataDir, "-m", "fast", "stop"], {
    env: cluster.env,
    encoding: "utf8",
  });
  rmSync(cluster.socketDir, { recursive: true, force: true });
  rmSync(cluster.dataDir, { recursive: true, force: true });
}

async function createGateDatabase(adminUrl: string): Promise<void> {
  const admin = new Pool({ connectionString: adminUrl, max: 1, connectionTimeoutMillis: 4000 });
  try {
    const existing = await admin.query<{ datname: string }>("select datname from pg_database where datname = $1", [DB_NAME]);
    if (existing.rows.length === 0) await admin.query(`create database ${DB_NAME}`);
  } finally {
    await admin.end();
  }
}

/**
 * Creates the database and migrates it. Any failure after the cluster is
 * already running stops and deletes only that cluster.
 */
async function openOwnedDatabase(
  cluster: OwnedCluster,
  steps?: {
    create?: (adminUrl: string) => Promise<void>;
    migrate?: (target: Pool) => Promise<void>;
  },
): Promise<Pool> {
  let opened: Pool | null = null;
  try {
    await (steps?.create ?? createGateDatabase)(cluster.adminUrl);
    opened = new Pool({ connectionString: cluster.databaseUrl, max: 4, connectionTimeoutMillis: 4000 });
    await (steps?.migrate ?? applyMigrations)(opened);
    return opened;
  } catch (error) {
    await opened?.end().catch(() => undefined);
    stopOwnedCluster(cluster);
    throw error;
  }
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
  return { owner, epoch, ttlMs: 60_000 };
}

function harnessLease(): LeaseExpectation {
  return owned(HARNESS_OWNER, HARNESS_EPOCH);
}

async function commit(
  transition: TrialTransition,
  lease: LeaseExpectation = harnessLease(),
  hooks?: TransitionHooks,
): Promise<TrialRow> {
  return commitTrialTransition(transition, lease, hooks, sql);
}

before(async () => {
  const fromEnv = process.env.SHORTLINE_GATE3_PG_URL?.trim();
  if (fromEnv) {
    ownedCluster = null;
    pool = new Pool({ connectionString: fromEnv, max: 4, connectionTimeoutMillis: 4000 });
    sql = poolSql(pool);
    try {
      await applyMigrations(pool);
    } catch (error) {
      await pool.end().catch(() => undefined);
      throw error;
    }
    return;
  }
  const started = await startOwnedCluster();
  ownedCluster = started;
  try {
    pool = await openOwnedDatabase(started);
    sql = poolSql(pool);
  } catch (error) {
    ownedCluster = null;
    throw error;
  }
});

after(async () => {
  await pool?.end().catch(() => undefined);
  if (ownedCluster) {
    const started = ownedCluster;
    ownedCluster = null;
    stopOwnedCluster(started);
  }
});

beforeEach(async () => {
  await pool.query("delete from live_trial where id = 'current'");
  await pool.query("delete from desk_runtime where id = 'primary'");
  await seedLease(HARNESS_OWNER, HARNESS_EPOCH);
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
    harnessLease(),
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
    harnessLease(),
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
  const returning = commit({ kind: "paper", expected: seeded, at: killAt + 1000 }, harnessLease(), {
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
  const killing = commit({ kind: "kill", expected: seeded, at: releaseAt + 1000 }, harnessLease(), {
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
    marginModeSource: "sub_account_api" as const,
    identityVerified: true,
    walletUserId: 42,
    marginAccounts: [{ id: 42, isSubAccount: false, marginMode: "isolated", matchesWalletUserId: true }],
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
    process.env.SHORTLINE_LEASE_OWNER = "worker-a";
    noteLeaseEpoch(4);
    await seedLease("worker-a", 4);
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
      riskPolicy: testingRiskPolicy(500, 85),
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
      riskPolicy: testingRiskPolicy(500, 85),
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
      riskPolicy: testingRiskPolicy(500, 85),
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
      riskPolicy: testingRiskPolicy(500, 85),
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
      riskPolicy: testingRiskPolicy(500, 85),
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
      riskPolicy: testingRiskPolicy(500, 85),
      auditLive: async () => undefined,
      readExchangeBook: async () => ({ sizes: [], orderBook: "empty" }),
    });
    const done = await loadTrial(sql);
    assert.equal(done?.releasedAt, now + 50);
    assert.equal(done?.killedAt, now + 30);
    assert.equal(calls.length, 0);
  });
});

test("production arm, kill, and return fail closed without an owner, an epoch, or a current lease", async () => {
  await withControlEnv(async () => {
    const now = Date.parse("2026-12-08T16:00:00.000Z");
    await seedLease("worker-a", 4);
    const seeded = await seedTrial(row({ killedAt: now - 1000 }));
    if (!seeded) throw new Error("seed missing");
    let probes = 0;
    const io = {
      sql,
      panel: quietPanel,
      riskPolicy: testingRiskPolicy(500, 85),
      auditLive: async () => undefined,
      probeAccount: async () => {
        probes += 1;
        return goodProbe();
      },
      readExchangeBook: async () => ({ sizes: [] as number[], orderBook: "empty" as const }),
    };
    const unchanged = async () => {
      assert.deepEqual(await loadTrial(sql), seeded);
      const lease = await readLease();
      assert.equal(lease.owner, "worker-a");
      assert.equal(lease.epoch, 4);
      assert.equal(lease.until, Date.parse(OLD_LEASE));
    };
    delete process.env.SHORTLINE_LEASE_OWNER;
    noteLeaseEpoch(null);
    await assert.rejects(armLiveTrial(ARM_PHRASE, now, io), /Worker lease was lost/);
    await assert.rejects(killLiveTrial(KILL_PHRASE, now, io), /Worker lease was lost/);
    await assert.rejects(returnToPaper(PAPER_PHRASE, now, io), /Worker lease was lost/);
    await unchanged();
    noteLeaseEpoch(4);
    await assert.rejects(armLiveTrial(ARM_PHRASE, now, io), /Worker lease was lost/);
    await assert.rejects(killLiveTrial(KILL_PHRASE, now, io), /Worker lease was lost/);
    await assert.rejects(returnToPaper(PAPER_PHRASE, now, io), /Worker lease was lost/);
    await unchanged();
    process.env.SHORTLINE_LEASE_OWNER = "worker-a";
    noteLeaseEpoch(null);
    await assert.rejects(armLiveTrial(ARM_PHRASE, now, io), /Worker lease was lost/);
    await assert.rejects(killLiveTrial(KILL_PHRASE, now, io), /Worker lease was lost/);
    await assert.rejects(returnToPaper(PAPER_PHRASE, now, io), /Worker lease was lost/);
    await unchanged();
    assert.equal(probes, 0);
    noteLeaseEpoch(4);
    await seedLease("worker-b", 9);
    await assert.rejects(armLiveTrial(ARM_PHRASE, now, io), /Worker lease was lost/);
    assert.equal(probes, 1);
    await assert.rejects(killLiveTrial(KILL_PHRASE, now, io), /Worker lease was lost/);
    await assert.rejects(returnToPaper(PAPER_PHRASE, now, io), /Worker lease was lost/);
    assert.equal(probes, 1);
    assert.deepEqual(await loadTrial(sql), seeded);
    const stale = await readLease();
    assert.equal(stale.owner, "worker-b");
    assert.equal(stale.epoch, 9);
    assert.equal(stale.until, Date.parse(OLD_LEASE));
  });
});

test("a transition without a usable owner, epoch, or ttl does not write", async () => {
  const seeded = await seedTrial(row({ killedAt: Date.parse("2026-12-08T12:00:00.000Z") }));
  if (!seeded) throw new Error("seed missing");
  await seedLease("worker-a", 4);
  const before = await readLease();
  const at = Date.parse("2026-12-08T12:01:00.000Z");
  const bad: LeaseExpectation[] = [
    { owner: "", epoch: 4, ttlMs: 60_000 },
    { owner: "   ", epoch: 4, ttlMs: 60_000 },
    { owner: "worker-a", epoch: 1.5, ttlMs: 60_000 },
    { owner: "worker-a", epoch: -1, ttlMs: 60_000 },
    { owner: "worker-a", epoch: 4, ttlMs: 0 },
    { owner: "worker-a", epoch: 4, ttlMs: Number.NaN },
    { owner: "worker-a", epoch: 4, ttlMs: Number.POSITIVE_INFINITY },
  ];
  for (const lease of bad) {
    await assert.rejects(
      commitTrialTransition({ kind: "kill", expected: seeded, at }, lease, undefined, sql),
      /Worker lease was lost/,
    );
  }
  assert.equal((await loadTrial(sql))?.killedAt, seeded.killedAt);
  const afterLease = await readLease();
  assert.equal(afterLease.owner, before.owner);
  assert.equal(afterLease.epoch, before.epoch);
  assert.equal(afterLease.until, before.until);
});

test("a database release whose token write fails does not authorize an entry or clear the saved short", async () => {
  await withControlEnv(async () => {
    const now = Date.parse("2026-12-08T17:00:00.000Z");
    process.env.SHORTLINE_LEASE_OWNER = "worker-a";
    noteLeaseEpoch(4);
    await seedLease("worker-a", 4);
    const seeded = await seedTrial(row({ armedAt: now - 60_000, expiresAt: now + 3_600_000, killedAt: now - 1000 }));
    if (!seeded) throw new Error("seed missing");
    const dir = mkdtempSync(path.join(tmpdir(), "shortline-release-"));
    chmodSync(dir, 0o700);
    process.env.SHORTLINE_STATE_DIR = dir;
    const saved: ManagementToken = {
      schemaVersion: 1,
      trialId: "current",
      armedAt: seeded.armedAt,
      expiresAt: seeded.expiresAt,
      killedAt: seeded.killedAt,
      releasedAt: null,
      armedAvailableInr: seeded.armedAvailableInr,
      armedTotalInr: seeded.armedTotalInr,
      lastSuccessfulDbReadAt: now - 60_000,
      leaseOwner: "worker-a",
      leaseEpoch: 4,
      productId: 27,
      productSymbol: "BTCUSD",
      shortGeneration: 1,
      confirmedShortSize: -4,
      confirmedAt: now - 50_000,
      flatAt: null,
      openedByClientOrderId: "slentry-open",
      stopIntent: null,
      inflight: null,
      mode: "manage",
    };
    const acquired = await acquireManagementAuthority(dir);
    if (!acquired.ok) throw new Error(acquired.reason);
    try {
      assert.equal(await writeManagementToken(dir, saved), true);
      const seen: { token: ManagementToken | null } = { token: null };
      await assert.rejects(
        returnToPaper(PAPER_PHRASE, now, {
          sql,
          panel: quietPanel,
      riskPolicy: testingRiskPolicy(500, 85),
          auditLive: async () => undefined,
          readExchangeBook: async () => ({ sizes: [], orderBook: "empty" }),
          writeManagementToken: async (_dir, token) => {
            seen.token = token;
            return false;
          },
        }),
        /DATABASE RELEASE LATCHED/,
      );
      const stored = await loadTrial(sql);
      assert.equal(stored?.releasedAt, now);
      assert.equal(stored?.killedAt, seeded.killedAt);
      const onDisk = await readManagementToken(dir);
      assert.equal(onDisk?.releasedAt, null);
      assert.equal(onDisk?.confirmedShortSize, -4);
      assert.equal(onDisk?.flatAt, null);
      assert.equal(onDisk?.inflight, null);
      assert.equal(seen.token?.releasedAt, now);
      assert.equal(seen.token?.confirmedShortSize, -4);
      assert.equal(seen.token?.flatAt, null);
      assert.equal(releaseLeftTokenBehind(stored ?? { releasedAt: null }, onDisk), true);
      const gate = assessTrial({
        unlock: "I_UNDERSTAND_LIVE_RISK",
        trial: stored,
        now,
        killed: stored?.killedAt != null,
      });
      assert.equal(gate.entriesAllowed, false);
      assert.equal(gate.manageExchange, false);
      assert.equal(liveFollowUp({ signalFailed: false, trialLoaded: true, manageExchange: gate.manageExchange }).runExchange, false);
      assert.equal(
        entryAllowed({
          gateEntries: gate.entriesAllowed,
          blockNewEntries: true,
          marketOk: true,
          proposalReady: true,
          riskApproved: true,
        }),
        false,
      );
      const synced = applyTrial(onDisk, stored ?? seeded, now, "worker-a", 4);
      assert.equal(synced.releasedAt, now);
      assert.equal(synced.confirmedShortSize, -4);
      assert.equal(synced.flatAt, null);
      assert.equal(synced.inflight, null);
      assert.equal(peekDeskMonitor().manual, true);
      assert.equal(peekDeskMonitor().phrase, RELEASE_TOKEN_UNSAVED);
    } finally {
      await releaseManagementAuthority();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("a kill whose token write fails keeps the latch and does not clear the saved short", async () => {
  await withControlEnv(async () => {
    const now = Date.parse("2026-12-08T17:30:00.000Z");
    process.env.SHORTLINE_LEASE_OWNER = "worker-a";
    noteLeaseEpoch(4);
    await seedLease("worker-a", 4);
    const seeded = await seedTrial(row({ armedAt: now - 60_000, expiresAt: now + 3_600_000 }));
    if (!seeded) throw new Error("seed missing");
    const dir = mkdtempSync(path.join(tmpdir(), "shortline-kill-"));
    chmodSync(dir, 0o700);
    process.env.SHORTLINE_STATE_DIR = dir;
    const inflight = {
      role: "entry" as const,
      clientOrderId: "slentry-open",
      trialId: "current",
      productId: 27,
      productSymbol: "BTCUSD",
      attempt: 0,
      sentAt: now - 40_000,
      shortGeneration: 1,
      stopPriceUsd: 110,
    };
    const saved: ManagementToken = {
      schemaVersion: 1,
      trialId: "current",
      armedAt: seeded.armedAt,
      expiresAt: seeded.expiresAt,
      killedAt: null,
      releasedAt: null,
      armedAvailableInr: seeded.armedAvailableInr,
      armedTotalInr: seeded.armedTotalInr,
      lastSuccessfulDbReadAt: now - 60_000,
      leaseOwner: "worker-a",
      leaseEpoch: 4,
      productId: 27,
      productSymbol: "BTCUSD",
      shortGeneration: 1,
      confirmedShortSize: -4,
      confirmedAt: now - 50_000,
      flatAt: null,
      openedByClientOrderId: "slentry-open",
      stopIntent: null,
      inflight,
      mode: "manage",
    };
    const acquired = await acquireManagementAuthority(dir);
    if (!acquired.ok) throw new Error(acquired.reason);
    let fetches = 0;
    globalThis.fetch = async () => {
      fetches += 1;
      throw new Error("fetch was called");
    };
    try {
      assert.equal(await writeManagementToken(dir, saved), true);
      const seen: { token: ManagementToken | null } = { token: null };
      await assert.rejects(
        killLiveTrial(KILL_PHRASE, now, {
          sql,
          panel: quietPanel,
      riskPolicy: testingRiskPolicy(500, 85),
          auditLive: async () => undefined,
          writeManagementToken: async (_dir, token) => {
            seen.token = token;
            return false;
          },
        }),
        /KILL LATCHED\. Management token was not updated/,
      );
      const stored = await loadTrial(sql);
      assert.equal(stored?.killedAt, now);
      assert.equal(stored?.releasedAt, null);
      assert.equal(stored?.armedAt, seeded.armedAt);
      const onDisk = await readManagementToken(dir);
      assert.equal(onDisk?.killedAt, null);
      assert.equal(onDisk?.releasedAt, null);
      assert.equal(onDisk?.confirmedShortSize, -4);
      assert.equal(onDisk?.flatAt, null);
      assert.equal(onDisk?.inflight?.clientOrderId, "slentry-open");
      assert.equal(onDisk?.inflight?.role, "entry");
      assert.equal(seen.token?.killedAt, now);
      assert.equal(seen.token?.confirmedShortSize, -4);
      assert.equal(seen.token?.flatAt, null);
      assert.equal(seen.token?.inflight?.clientOrderId, "slentry-open");
      assert.equal(seen.token?.releasedAt, null);
      const gate = assessTrial({
        unlock: "I_UNDERSTAND_LIVE_RISK",
        trial: stored,
        now,
        killed: stored?.killedAt != null,
      });
      assert.equal(gate.entriesAllowed, false);
      assert.equal(gate.manageExchange, true);
      assert.equal(gate.mode, "LIVE");
      const synced = applyTrial(onDisk, stored ?? seeded, now, "worker-a", 4);
      assert.equal(synced.killedAt, now);
      assert.equal(synced.confirmedShortSize, -4);
      assert.equal(synced.flatAt, null);
      assert.equal(synced.inflight?.clientOrderId, "slentry-open");
      assert.equal(fetches, 0);
      assert.match(
        peekDeskMonitor().phrase ?? "",
        /KILL LATCHED\. Management token was not updated\. No order was sent\. The saved position was not cleared\./,
      );
    } finally {
      await releaseManagementAuthority();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("cleanup stops only a cluster this file started", async () => {
  const alien = mkdtempSync(path.join(tmpdir(), "shortline-alien-"));
  writeFileSync(path.join(alien, "postmaster.pid"), "999999\n");
  stopOwnedCluster({
    port: 1,
    dataDir: alien,
    socketDir: alien,
    pgCtl: "pg_ctl",
    env: process.env,
    adminUrl: "",
    databaseUrl: "",
  });
  assert.equal(existsSync(alien), true);
  assert.equal(existsSync(path.join(alien, "postmaster.pid")), true);
  rmSync(alien, { recursive: true, force: true });
  if (process.env.SHORTLINE_GATE3_PG_URL?.trim()) {
    assert.equal(ownedCluster, null);
    return;
  }
  if (!ownedCluster) throw new Error("the harness did not record the cluster it started");
  const primaryDir = ownedCluster.dataDir;
  const extra = await startOwnedCluster();
  const probe = new Pool({ connectionString: extra.adminUrl, max: 1, connectionTimeoutMillis: 4000 });
  try {
    const result = await probe.query<{ ok: number }>("select 1 as ok");
    assert.equal(Number(result.rows[0]?.ok), 1);
    assert.equal(await portOpen(extra.port), true);
    await probe.end();
    stopOwnedCluster(extra);
    assert.equal(existsSync(extra.dataDir), false);
    assert.equal(existsSync(extra.socketDir), false);
    assert.equal(await portOpen(extra.port), false);
    await pool.query("select 1");
    assert.equal(existsSync(primaryDir), true);
    assert.equal(existsSync(path.join(primaryDir, MARKER)), true);
  } finally {
    await probe.end().catch(() => undefined);
    if (existsSync(extra.dataDir)) stopOwnedCluster(extra);
  }
});

test("database creation or migration failure still removes the cluster this file started", async () => {
  if (process.env.SHORTLINE_GATE3_PG_URL?.trim()) {
    assert.equal(ownedCluster, null);
    return;
  }
  if (!ownedCluster) throw new Error("the harness did not record the cluster it started");
  const primaryDir = ownedCluster.dataDir;
  const created = await startOwnedCluster();
  await assert.rejects(
    openOwnedDatabase(created, {
      create: async () => {
        throw new Error("create failed");
      },
    }),
    /create failed/,
  );
  assert.equal(existsSync(created.dataDir), false);
  assert.equal(existsSync(created.socketDir), false);
  assert.equal(await portOpen(created.port), false);

  const migrated = await startOwnedCluster();
  await assert.rejects(
    openOwnedDatabase(migrated, {
      migrate: async () => {
        throw new Error("migration setup failed");
      },
    }),
    /migration setup failed/,
  );
  assert.equal(existsSync(migrated.dataDir), false);
  assert.equal(existsSync(migrated.socketDir), false);
  assert.equal(await portOpen(migrated.port), false);
  await pool.query("select 1");
  assert.equal(existsSync(primaryDir), true);
  assert.equal(existsSync(path.join(primaryDir, MARKER)), true);
});
