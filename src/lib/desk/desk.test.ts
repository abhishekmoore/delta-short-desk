import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { auditCandidates } from "./agents/auditor.ts";
import { rememberClose } from "./agents/memory.ts";
import { analyseSentiment } from "./agents/sentiment.ts";
import { scanTopThree } from "./agents/scanner.ts";
import { analyseTechnical } from "./agents/technical.ts";
import { withTimeout } from "./graph.ts";
import { freshAccount, managePositions, openShort } from "./paper.ts";
import { orchestrate } from "./orchestrate.ts";
import { evaluateRisk } from "./risk.ts";
import { analyseRotation } from "./agents/rotation.ts";
import { DEFAULT_CONFIG, resolveConfig, type Candle, type Quote, type ScannerReport, type TokenProfile } from "./types.ts";
import { selectUniverse } from "./universe.ts";

const NOW = Date.parse("2026-12-07T10:00:00.000Z");

function quote(overrides: Partial<Quote> & { symbol: string }): Quote {
  return {
    productId: 1,
    mark: 100,
    bid: 99.9,
    ask: 100.1,
    change24h: 0,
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
    spreadBps: 20,
    ...overrides,
  };
}

function band(count: number, change: number, prefix = "ALT"): Quote[] {
  return Array.from({ length: count }, (_, i) =>
    quote({
      symbol: `${prefix}${i}USD`,
      change24h: change,
      mark: 10 + i,
      bid: 10 + i - 0.01,
      ask: 10 + i + 0.01,
      high24: 12 + i,
      low24: 8 + i,
    }),
  );
}

describe("sentiment", () => {
  it("classifies the Delta universe without a BTC or ETH benchmark", () => {
    const bull = analyseSentiment(band(16, 2.2, "UP"), NOW);
    assert.equal(bull.sentiment, "BULLISH");
    assert.equal(bull.evidence.btcUsedAsBenchmark, false);
    assert.equal(bull.evidence.ethUsedAsBenchmark, false);
    assert.equal(analyseSentiment(band(16, -2.4, "DN"), NOW).sentiment, "BEARISH");
    assert.equal(analyseSentiment(band(4, -3, "THIN"), NOW).sentiment, "UNCERTAIN");
  });
});

describe("universe", () => {
  it("keeps eligible perpetuals and does not whitelist symbols", () => {
    const raw = [
      {
        symbol: "AAAUSD",
        contract_type: "perpetual_futures",
        product_trading_status: "operational",
        mark_price: "2",
        quotes: { best_bid: "1.999", best_ask: "2.001" },
        turnover_usd: 200_000,
        timestamp: NOW * 1000,
        contract_value: "1",
        mark_change_24h: "-3",
        oi_value_usd: "50000",
      },
      {
        symbol: "BBBUSD",
        contract_type: "call_options",
        product_trading_status: "operational",
        mark_price: "1",
        quotes: { best_bid: "1", best_ask: "1.01" },
        turnover_usd: 9_000_000,
        timestamp: NOW * 1000,
        contract_value: "1",
      },
      {
        symbol: "OLDUSD",
        contract_type: "perpetual_futures",
        product_trading_status: "operational",
        mark_price: "1",
        quotes: { best_bid: "1", best_ask: "1.01" },
        turnover_usd: 900_000,
        timestamp: (NOW - 10 * 60_000) * 1000,
        contract_value: "1",
      },
    ];
    const { eligible, excluded } = selectUniverse(raw, NOW, DEFAULT_CONFIG);
    assert.deepEqual(eligible.map((q) => q.symbol), ["AAAUSD"]);
    assert.ok(excluded.some((row) => row.symbol === "BBBUSD"));
    assert.ok(excluded.some((row) => row.symbol === "OLDUSD"));
  });
});

describe("scanner", () => {
  it("does not crown an exhausted loser", () => {
    const base = band(12, 1, "MKT");
    const crash = quote({
      symbol: "CRASHUSD",
      change24h: -32,
      mark: 8.1,
      bid: 8.05,
      ask: 8.12,
      high24: 12,
      low24: 8,
      turnoverUsd: 2_000_000,
    });
    const soft = quote({
      symbol: "SOFTUSD",
      change24h: -4,
      mark: 10.4,
      bid: 10.38,
      ask: 10.42,
      high24: 12,
      low24: 9,
      turnoverUsd: 1_500_000,
      oiUsd: 400_000,
    });
    const sentiment = analyseSentiment([...base, crash, soft], NOW);
    const rotation = analyseRotation([...base, crash, soft], sentiment, NOW);
    const scanned = scanTopThree([...base, crash, soft], sentiment, rotation, 1, NOW);
    assert.ok(scanned.candidates.length <= 3);
    assert.ok(scanned.candidates.length >= 1);
    assert.equal(scanned.candidates.some((c) => c.symbol === "CRASHUSD"), false);
    assert.equal(scanned.candidates[0]?.symbol, "SOFTUSD");
  });
});

describe("auditor", () => {
  it("lets recorded squeeze history outrank a cleaner token", () => {
    const sentiment = analyseSentiment(band(14, 0.2), NOW);
    const rotation = analyseRotation([], sentiment, NOW);
    const scanner: ScannerReport = {
      agent: "scanner",
      scanned: 2,
      analysedAt: new Date(NOW).toISOString(),
      candidates: [
        {
          symbol: "TRAPUSD",
          mark: 10,
          change24h: -4,
          turnoverUsd: 1_000_000,
          oiUsd: 100_000,
          spreadBps: 8,
          score: 6,
          liquidityNote: "deep",
          why: "raw lead",
          risks: ["history"],
          quoteTimestamp: new Date(NOW).toISOString(),
          dataAgeMs: 0,
        },
        {
          symbol: "CLEANUSD",
          mark: 9,
          change24h: -3.2,
          turnoverUsd: 800_000,
          oiUsd: 90_000,
          spreadBps: 8,
          score: 5.4,
          liquidityNote: "deep",
          why: "second",
          risks: ["none"],
          quoteTimestamp: new Date(NOW).toISOString(),
          dataAgeMs: 0,
        },
      ],
    };
    const profiles = new Map<string, TokenProfile>([
      [
        "TRAPUSD",
        {
          symbol: "TRAPUSD",
          evaluations: 3,
          selections: 1,
          rejections: 0,
          shortsOpened: 2,
          shortsClosed: 2,
          wins: 0,
          losses: 2,
          failedFollowthroughs: 2,
          squeezeLike: 2,
          realizedPnl: -40,
          notes: [],
        },
      ],
    ]);
    const decision = auditCandidates(
      scanner,
      sentiment,
      rotation,
      profiles,
      new Map([
        ["TRAPUSD", quote({ symbol: "TRAPUSD", change24h: -4 })],
        ["CLEANUSD", quote({ symbol: "CLEANUSD", change24h: -3.2 })],
      ]),
      2.5,
      NOW,
    );
    assert.equal(decision.decision, "SELECT");
    assert.equal(decision.symbol, "CLEANUSD");
    assert.match(decision.comparedWith, /TRAPUSD/);
  });
});

describe("technical", () => {
  it("refuses to chase a fresh air-pocket", () => {
    const calm: Candle[] = Array.from({ length: 30 }, (_, i) => ({
      time: i,
      open: 100,
      high: 100.4,
      low: 99.6,
      close: 100,
      volume: 10,
    }));
    const crashed = calm.map((c) => ({ ...c }));
    crashed[27] = { time: 27, open: 100, high: 100, low: 90, close: 90, volume: 50 };
    crashed[28] = { time: 28, open: 90, high: 90, low: 80, close: 80, volume: 50 };
    crashed[29] = { time: 29, open: 80, high: 80, low: 70, close: 70, volume: 50 };
    const flat = calm;
    const report = analyseTechnical(
      quote({ symbol: "DROPUSD", mark: 70, bid: 69.8, ask: 70.1, high24: 101, low24: 70 }),
      { m15: crashed, h1: flat, h4: flat },
      NOW,
    );
    assert.equal(report.classification, "NO_TRADE");
  });
});

describe("risk engine", () => {
  it("queues when capacity is full and halts on drawdown", () => {
    const account = freshAccount(10_000);
    const position = openShort({
      id: "p1",
      quote: quote({ symbol: "ONEUSD" }),
      qty: 1,
      leverage: 1,
      stop: 102,
      tp1: 97,
      tp2: 95,
      plannedLoss: 30,
      account,
      now: NOW,
      feeBps: 5,
    }).position;
    const full = evaluateRisk(
      {
        agent: "execution",
        action: "ENTER_SHORT",
        symbol: "TWOUSD",
        entry: 50,
        stop: 51,
        invalidation: 51,
        tp1: 48.6,
        tp2: 47.6,
        qty: 2,
        leverage: 1,
        margin: 100,
        plannedLoss: 4,
        fees: 1,
        slippageUsd: 0.2,
        riskReward: 1.4,
        contractValue: 1,
        riskFrac: 0.005,
        reasons: ["capacity check"],
        management: [],
        analysedAt: new Date(NOW).toISOString(),
      },
      account,
      [position, { ...position, id: "p2", symbol: "OTHERUSD" }],
      10_000,
      { ...DEFAULT_CONFIG, maxPositions: 2 },
    );
    assert.equal(full.outcome, "WAIT");
    assert.equal(full.queue, true);

    const halted = evaluateRisk(
      {
        agent: "execution",
        action: "ENTER_SHORT",
        symbol: "TWOUSD",
        entry: 50,
        stop: 51,
        invalidation: 51,
        tp1: 48,
        tp2: 47,
        qty: 1,
        leverage: 1,
        margin: 50,
        plannedLoss: 2,
        fees: 0,
        slippageUsd: 0,
        riskReward: 1.4,
        contractValue: 1,
        riskFrac: 0.004,
        reasons: [],
        management: [],
        analysedAt: new Date(NOW).toISOString(),
      },
      { ...account, peakEquity: 10_000 },
      [],
      8_500,
      DEFAULT_CONFIG,
    );
    assert.equal(halted.outcome, "HALT_TRADING");
  });

  it("never treats the live flag as enabled", () => {
    const config = resolveConfig({ LIVE_TRADING_ENABLED: "true", DELTA_API_BASE: "https://api.india.delta.exchange" });
    assert.equal(config.liveTradingEnabled, false);
    assert.equal(config.liveRequested, true);
  });
});

describe("paper book", () => {
  it("marks a short in profit and covers it when the stop trades", () => {
    const account = freshAccount(10_000);
    const opened = openShort({
      id: "s1",
      quote: quote({ symbol: "AAAUSD", mark: 100, bid: 100, ask: 100.05, contractValue: 1 }),
      qty: 10,
      leverage: 2,
      stop: 103,
      tp1: 96,
      tp2: 93,
      plannedLoss: 40,
      account,
      now: NOW,
      feeBps: 5,
    });
    const marked = managePositions(
      [opened.position],
      opened.account,
      new Map([
        [
          "AAAUSD",
          quote({ symbol: "AAAUSD", mark: 97, bid: 96.9, ask: 97.1, contractValue: 1 }),
        ],
      ]),
      NOW,
      5,
    );
    const live = marked.positions.find((p) => p.state === "OPEN");
    assert.ok(live);
    assert.ok((live?.unrealizedPnl ?? 0) > 0);

    const stopped = managePositions(
      [opened.position],
      opened.account,
      new Map([
        ["AAAUSD", quote({ symbol: "AAAUSD", mark: 104, bid: 103.8, ask: 104.2, contractValue: 1 })],
      ]),
      NOW,
      5,
    );
    const closed = stopped.positions.find((p) => p.id === "s1");
    assert.equal(closed?.state, "CLOSED");
    assert.equal(closed?.exitReason, "stop");
    assert.ok((closed?.realizedPnl ?? 0) < 0);
    const profiles = new Map();
    if (closed) rememberClose(profiles, closed, new Date(NOW).toISOString());
    assert.equal(profiles.get("AAAUSD")?.squeezeLike, 1);
  });
});

describe("orchestration", () => {
  it("keeps discovery running while a short is already open", async () => {
    const account = freshAccount(10_000);
    const held = openShort({
      id: "held",
      quote: quote({ symbol: "HELDUSD", mark: 20, bid: 20, ask: 20.02 }),
      qty: 2,
      leverage: 1,
      stop: 21,
      tp1: 18,
      tp2: 17,
      plannedLoss: 10,
      account,
      now: NOW,
      feeBps: 5,
    });
    const quotes = [
      quote({ symbol: "HELDUSD", mark: 19.4, bid: 19.3, ask: 19.5, change24h: -2 }),
      ...band(14, 1.5, "SCAN"),
    ];
    const cycle = await orchestrate({
      quotes,
      book: {
        account: held.account,
        positions: [held.position],
        queue: [],
        profiles: [],
      },
      config: DEFAULT_CONFIG,
      now: NOW,
      loadCandles: async () => [],
    });
    assert.ok(cycle.events.some((event) => event.symbol === "HELDUSD"));
    assert.equal(cycle.book.positions.some((p) => p.id === "held" && p.state === "OPEN"), true);
    assert.ok(cycle.scanner);
    assert.equal(cycle.traces.some((trace) => trace.workflow === "management"), true);
    assert.equal(cycle.traces.some((trace) => trace.workflow === "discovery"), true);
    assert.equal(cycle.openedId, null);
  });
});

describe("graph", () => {
  it("times out a stuck node", async () => {
    await assert.rejects(
      () => withTimeout(new Promise(() => undefined), 20, "stuck-agent"),
      /timed out/,
    );
  });
});
