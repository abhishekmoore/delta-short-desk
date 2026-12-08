import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { auditCandidates } from "./agents/auditor.ts";
import { analyseRotation } from "./agents/rotation.ts";
import { analyseSentiment } from "./agents/sentiment.ts";
import type { Sql } from "../db.ts";
import { executeDeskCycle } from "./cycle.ts";
import { coldView } from "./view.ts";
import { emptyRuntime } from "./health.ts";
import { freshAccount, openShort } from "./paper.ts";
import { claimWorkerLease, loadBook, releaseWorkerLease, renewWorkerLease, saveCycle } from "./store.ts";
import { DEFAULT_CONFIG, type QueuedProposal, type Quote, type ScannerReport, type TokenProfile } from "./types.ts";

const NOW = Date.parse("2026-12-07T12:00:00.000Z");

function quote(symbol: string): Quote {
  return {
    productId: 1,
    symbol,
    mark: 100,
    bid: 100,
    ask: 100.05,
    change24h: -3,
    turnoverUsd: 500_000,
    oiUsd: 200_000,
    oiChange6hUsd: 0,
    volume: 10_000,
    high24: 110,
    low24: 90,
    funding: 0,
    timestampMs: NOW,
    contractValue: 1,
    tickSize: 0.01,
    description: "",
    tags: [],
    spreadBps: 5,
    notionalType: "vanilla",
    maxExchangeLeverage: 2,
    positionSizeLimit: null,
    minOrderSize: 1,
    tradable: true,
    tradableReason: null,
    feeBps: 5,
  };
}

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

async function openDb(): Promise<{ dir: string; db: PGlite; sql: Sql; close: () => Promise<void> }> {
  const dir = mkdtempSync(path.join(tmpdir(), "shortline-"));
  const db = new PGlite({ dataDir: dir });
  await db.waitReady;
  const root = path.resolve(import.meta.dirname, "../../..");
  for (const name of ["0002_shortline.sql", "0003_shortline_reliability.sql", "0006_shortline_lease_epoch.sql"]) {
    await db.exec(readFileSync(path.join(root, "migrations", name), "utf8"));
  }
  return {
    dir,
    db,
    sql: asSql(db as unknown as Queryable),
    close: async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("durable paper book", () => {
  let dir = "";
  let db: PGlite | null = null;
  let sql: Sql | null = null;

  before(async () => {
    const opened = await openDb();
    dir = opened.dir;
    db = opened.db;
    sql = opened.sql;
  });

  after(async () => {
    try {
      await db?.close();
    } catch {
      // The restart test may already have closed the first handle.
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("rolls back a cycle that would double-open a symbol and keeps the previous cash", async () => {
    const client = sql;
    if (!client) throw new Error("db missing");
    await client.query(
      "insert into paper_account (id, cash, realized_pnl, peak_equity, halted, fees_paid) values ('primary', 111, 0, 111, false, 0)",
    );
    const opened = openShort({
      id: "a",
      quote: quote("DUPUSD"),
      qty: 1,
      leverage: 1,
      stop: 103,
      tp1: 96,
      tp2: 90,
      plannedLoss: 12,
      account: freshAccount(10_000),
      now: NOW,
      feeBps: 5,
      slippageBps: 5,
    });
    const duplicate = { ...opened.position, id: "b" };
    await assert.rejects(() =>
      saveCycle(
        {
          account: { ...opened.account, cash: 5_000 },
          positions: [opened.position, duplicate],
          queue: [],
          profiles: [],
        },
        coldView(DEFAULT_CONFIG, emptyRuntime()),
        { ...emptyRuntime(), recoveryOk: true, heartbeatAt: new Date(NOW).toISOString(), lastManagementAt: new Date(NOW).toISOString() },
        client,
      ),
    );
    const book = await loadBook(10_000, client);
    assert.equal(book.account.cash, 111);
    assert.equal(book.positions.length, 0);
  });

  it("reloads an open short in a new process and manages it before discovery", async () => {
    const client = sql;
    const current = db;
    if (!client || !current) throw new Error("db missing");
    const opened = openShort({
      id: "restart",
      quote: quote("HELDUSD"),
      qty: 2,
      leverage: 1,
      stop: 103,
      tp1: 90,
      tp2: 80,
      plannedLoss: 40,
      account: freshAccount(10_000),
      now: NOW,
      feeBps: 5,
      slippageBps: 5,
    });
    const cold = coldView(DEFAULT_CONFIG, emptyRuntime());
    await saveCycle(
      { account: opened.account, positions: [opened.position], queue: [], profiles: [] },
      { ...cold, generatedAt: new Date(NOW).toISOString() },
      emptyRuntime(),
      client,
    );
    await current.close();
    const reopened = new PGlite({ dataDir: dir });
    await reopened.waitReady;
    db = reopened;
    sql = asSql(reopened as unknown as Queryable);
    const restored = await loadBook(10_000, sql);
    assert.equal(restored.positions[0]?.symbol, "HELDUSD");
    assert.equal(restored.positions[0]?.state, "OPEN");
    let specCalls = 0;
    const view = await executeDeskCycle({
      config: DEFAULT_CONFIG,
      now: NOW,
      allowDiscovery: false,
      runtime: emptyRuntime(),
      loadBook: async () => restored,
      save: async (book, nextView, runtime) => {
        await saveCycle(book, nextView, runtime, sql ?? undefined);
      },
      fetchTickers: async () => [
        {
          symbol: "HELDUSD",
          contract_type: "perpetual_futures",
          mark_price: "104",
          quotes: { best_bid: "103.4", best_ask: "104.2" },
          turnover_usd: 10,
          timestamp: NOW * 1000,
          contract_value: "1",
        },
      ],
      fetchSpecs: async () => {
        specCalls += 1;
        return new Map();
      },
      loadCandles: async () => [],
    });
    assert.equal(specCalls, 0);
    assert.equal(view.closed[0]?.exitPrice, 104.2);
    assert.equal(view.workflows.discovery.ran, false);
    const again = await loadBook(10_000, sql);
    assert.equal(again.positions.find((p) => p.id === "restart")?.state, "CLOSED");
    assert.equal(again.account.cash !== 10_000, true);
  });

  it("keeps one worker lease and gives Agent 4 the saved token history on the next cycle", async () => {
    const client = sql;
    if (!client) throw new Error("db missing");
    const first = await claimWorkerLease("owner-a", 60_000, client);
    const blocked = await claimWorkerLease("owner-b", 60_000, client);
    const renewed = await claimWorkerLease("owner-a", 60_000, client);
    assert.equal(first.granted, true);
    assert.equal(blocked.granted, false);
    assert.equal(renewed.granted, true);
    if (first.granted && renewed.granted) assert.equal(renewed.epoch, first.epoch);
    await releaseWorkerLease("owner-a", client);
    const taken = await claimWorkerLease("owner-b", 60_000, client);
    assert.equal(taken.granted, true);
    if (first.granted && taken.granted) assert.equal(taken.epoch, first.epoch + 1);
    if (taken.granted) {
      assert.equal(await renewWorkerLease("owner-b", taken.epoch, 60_000, client), true);
      assert.equal(await renewWorkerLease("owner-a", taken.epoch, 60_000, client), false);
      assert.equal(await renewWorkerLease("owner-b", taken.epoch + 9, 60_000, client), false);
    }

    const profile: TokenProfile = {
      symbol: "TRAPUSD",
      evaluations: 2,
      selections: 1,
      rejections: 0,
      shortsOpened: 1,
      shortsClosed: 1,
      wins: 0,
      losses: 1,
      failedFollowthroughs: 1,
      squeezeLike: 1,
      partialCloses: 1,
      feesPaid: 1.2,
      slippagePaid: 0.4,
      realizedPnl: -18,
      notes: [
        {
          at: new Date(NOW).toISOString(),
          kind: "squeeze_like",
          detail: "Planned all-in $40.00. Realised $-18.00.",
          change24h: null,
          spreadBps: null,
        },
      ],
    };
    const cold = coldView(DEFAULT_CONFIG, emptyRuntime());
    await saveCycle(
      { account: freshAccount(10_000), positions: [], queue: [] as QueuedProposal[], profiles: [profile] },
      { ...cold, generatedAt: new Date(NOW).toISOString() },
      { ...emptyRuntime(), recoveryOk: true },
      client,
    );
    const loaded = await loadBook(10_000, client);
    const trap = loaded.profiles.find((row) => row.symbol === "TRAPUSD");
    assert.equal(trap?.squeezeLike, 1);
    assert.equal(trap?.partialCloses, 1);
    const quotes = [quote("TRAPUSD"), quote("OTHERUSD")];
    const sentiment = analyseSentiment(
      Array.from({ length: 12 }, (_, i) => ({ ...quote(`MKT${i}USD`), change24h: 0.4 })),
      NOW,
    );
    const rotation = analyseRotation(quotes, sentiment, NOW);
    const scanner: ScannerReport = {
      agent: "scanner",
      scanned: 2,
      analysedAt: new Date(NOW).toISOString(),
      candidates: [
        {
          symbol: "TRAPUSD",
          mark: 100,
          change24h: -3,
          turnoverUsd: 500_000,
          oiUsd: 200_000,
          spreadBps: 5,
          score: 6,
          liquidityNote: "deep",
          why: "saved history",
          risks: ["prior stop"],
          quoteTimestamp: new Date(NOW).toISOString(),
          dataAgeMs: 0,
        },
      ],
    };
    const decision = auditCandidates(
      scanner,
      sentiment,
      rotation,
      new Map(loaded.profiles.map((row) => [row.symbol, row])),
      new Map(quotes.map((row) => [row.symbol, row])),
      2.5,
      NOW,
    );
    assert.match(decision.cards[0]?.warnings.join(" ") ?? "", /stopped without ever trading in favour/);
    assert.ok((decision.cards[0]?.memoryPenalty ?? 0) > 0);
  });
});
