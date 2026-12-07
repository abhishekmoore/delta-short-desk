import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { auditCandidates } from "./agents/auditor.ts";
import { rememberClose, rememberPartial } from "./agents/memory.ts";
import { analyseSentiment } from "./agents/sentiment.ts";
import { scanTopThree } from "./agents/scanner.ts";
import { analyseTechnical } from "./agents/technical.ts";
import { withTimeout } from "./graph.ts";
import { freshAccount, managePositions, openShort } from "./paper.ts";
import { dropStaleQueue, orchestrate, queuedReconfirm } from "./orchestrate.ts";
import { evaluateRisk } from "./risk.ts";
import { analyseRotation } from "./agents/rotation.ts";
import {
  DEFAULT_CONFIG,
  resolveConfig,
  type Candle,
  type QueuedProposal,
  type Quote,
  type ScannerReport,
  type TokenProfile,
  type TradeProposal,
} from "./types.ts";
import { selectUniverse, buildManagementQuotes, oldestQuoteAge } from "./universe.ts";
import { alignShortPrices, indexSpecs, specFromProduct, feeBpsFromSpec } from "./specs.ts";
import { allInCost } from "./costs.ts";
import { createDeskWorker } from "./worker.ts";
import { executeDeskCycle } from "./cycle.ts";
import { assessHealth, emptyRuntime } from "./health.ts";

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
    notionalType: "vanilla",
    maxExchangeLeverage: 3,
    positionSizeLimit: null,
    minOrderSize: 1,
    tradable: true,
    tradableReason: null,
    feeBps: 5,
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
    const specs = indexSpecs(
      [
        {
          symbol: "AAAUSD",
          contract_type: "perpetual_futures",
          notional_type: "vanilla",
          contract_value: "1",
          tick_size: "0.01",
          initial_margin: "0.5",
          quoting_asset: { symbol: "USD" },
          settling_asset: { symbol: "USD" },
          taker_commission_rate: "0.0005",
        },
        {
          symbol: "OLDUSD",
          contract_type: "perpetual_futures",
          notional_type: "vanilla",
          contract_value: "1",
          tick_size: "0.01",
          initial_margin: "0.5",
          quoting_asset: { symbol: "USD" },
          settling_asset: { symbol: "USD" },
        },
        {
          symbol: "INVUSD",
          contract_type: "perpetual_futures",
          notional_type: "inverse",
          contract_value: "1",
          tick_size: "0.5",
          initial_margin: "0.01",
          quoting_asset: { symbol: "USD" },
          settling_asset: { symbol: "BTC" },
        },
      ],
      3,
    );
    const { eligible, excluded } = selectUniverse(
      [
        ...raw,
        {
          symbol: "INVUSD",
          contract_type: "perpetual_futures",
          product_trading_status: "operational",
          mark_price: "4",
          quotes: { best_bid: "3.995", best_ask: "4.005" },
          turnover_usd: 800_000,
          timestamp: NOW * 1000,
          contract_value: "1",
        },
      ],
      NOW,
      DEFAULT_CONFIG,
      specs,
    );
    assert.deepEqual(eligible.map((q) => q.symbol), ["AAAUSD"]);
    assert.ok(excluded.some((row) => row.symbol === "BBBUSD"));
    assert.ok(excluded.some((row) => row.symbol === "OLDUSD"));
    assert.ok(excluded.some((row) => row.symbol === "INVUSD" && /inverse/i.test(row.reason)));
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
          partialCloses: 0,
          feesPaid: 1,
          slippagePaid: 0,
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
        feeBps: 5,
        slippageBps: 5,
        maxExchangeLeverage: 3,
        positionSizeLimit: null,
        minOrderSize: 1,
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
        feeBps: 5,
        slippageBps: 0,
        maxExchangeLeverage: 3,
        positionSizeLimit: null,
        minOrderSize: 1,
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

function proposal(overrides: Partial<TradeProposal> = {}): TradeProposal {
  return {
    agent: "execution",
    action: "ENTER_SHORT",
    symbol: "AAAUSD",
    entry: 100,
    stop: 103,
    invalidation: 103,
    tp1: 96,
    tp2: 93,
    qty: 4,
    leverage: 1,
    margin: 400,
    plannedLoss: 1,
    fees: 0,
    slippageUsd: 0,
    riskReward: 1.4,
    contractValue: 1,
    riskFrac: 0.012,
    feeBps: 5,
    slippageBps: 5,
    maxExchangeLeverage: 3,
    positionSizeLimit: null,
    minOrderSize: 1,
    reasons: ["test"],
    management: [],
    analysedAt: new Date(NOW).toISOString(),
    ...overrides,
  };
}

function queued(overrides: Partial<QueuedProposal> & { id: string; symbol: string }): QueuedProposal {
  return {
    createdAt: new Date(NOW).toISOString(),
    expiresAt: new Date(NOW + 60_000).toISOString(),
    entry: 100,
    stop: 110,
    tp1: 90,
    tp2: 80,
    contractValue: 1,
    reason: "capacity",
    status: "QUEUED",
    ...overrides,
  };
}

function rawTicker(symbol: string, mark: number, bid: number, ask: number, extra: Record<string, unknown> = {}) {
  return {
    symbol,
    contract_type: "perpetual_futures",
    product_trading_status: "operational",
    mark_price: String(mark),
    quotes: { best_bid: String(bid), best_ask: String(ask) },
    turnover_usd: 500_000,
    timestamp: NOW * 1000,
    contract_value: "1",
    tick_size: "0.1",
    mark_change_24h: "-2",
    oi_value_usd: "100000",
    ...extra,
  };
}

function vanillaRow(symbol: string) {
  return {
    symbol,
    id: 7,
    contract_type: "perpetual_futures",
    notional_type: "vanilla",
    contract_value: "1",
    tick_size: "0.1",
    initial_margin: "0.5",
    quoting_asset: { symbol: "USD" },
    settling_asset: { symbol: "USD" },
    taker_commission_rate: "0.0005",
  };
}

function near(actual: number, expected: number, epsilon = 1e-9): void {
  assert.ok(Math.abs(actual - expected) < epsilon, `${actual} is not near ${expected}`);
}

describe("costs and risk", () => {
  it("rejects a contract whose all-in loss, not the price-only figure, breaks the cap", () => {
    const decision = evaluateRisk(
      proposal({
        entry: 10_000,
        stop: 10_119.9,
        qty: 4,
        contractValue: 1,
        plannedLoss: 1,
        leverage: 1,
      }),
      freshAccount(10_000),
      [],
      10_000,
      DEFAULT_CONFIG,
    );
    assert.equal(decision.outcome, "REJECT");
    assert.match(decision.reasons.join(" "), /all-in/i);
    const one = allInCost({
      entry: 10_000,
      stop: 10_119.9,
      qty: 1,
      contractValue: 1,
      feeBps: 5,
      slippageBps: 5,
    });
    assert.ok(one.plannedLoss > 10_000 * DEFAULT_CONFIG.maxRiskFrac);
    assert.ok(one.priceRisk < 10_000 * DEFAULT_CONFIG.maxRiskFrac);
  });

  it("refuses a second open short in the same symbol", () => {
    const opened = openShort({
      id: "open",
      quote: quote({ symbol: "AAAUSD", bid: 100, ask: 100.1 }),
      qty: 1,
      leverage: 1,
      stop: 103,
      tp1: 96,
      tp2: 93,
      plannedLoss: 20,
      account: freshAccount(10_000),
      now: NOW,
      feeBps: 5,
      slippageBps: 5,
    });
    const decision = evaluateRisk(
      proposal({ symbol: "AAAUSD" }),
      opened.account,
      [opened.position],
      10_000,
      DEFAULT_CONFIG,
    );
    assert.equal(decision.outcome, "REJECT");
    assert.match(decision.reasons.join(" "), /already open/);
  });

  it("queues when aggregate planned loss is already at the portfolio ceiling", () => {
    const account = freshAccount(10_000);
    const held = openShort({
      id: "held",
      quote: quote({ symbol: "OLDUSD", bid: 50, ask: 50.05 }),
      qty: 1,
      leverage: 1,
      stop: 55,
      tp1: 45,
      tp2: 40,
      plannedLoss: 10_000 * DEFAULT_CONFIG.maxPortfolioRiskFrac,
      account,
      now: NOW,
      feeBps: 5,
      slippageBps: 5,
    });
    const decision = evaluateRisk(
      proposal({ symbol: "NEWUSD", entry: 100, stop: 102, qty: 2 }),
      held.account,
      [held.position],
      10_000,
      DEFAULT_CONFIG,
    );
    assert.equal(decision.outcome, "WAIT");
    assert.equal(decision.queue, true);
    assert.match(decision.reasons.join(" "), /portfolio/i);
  });
});

describe("Delta contract specs", () => {
  it("sizes a vanilla BTCUSD fixture without treating it as a trading target", () => {
    const spec = specFromProduct(
      {
        symbol: "BTCUSD",
        id: 27,
        contract_type: "perpetual_futures",
        notional_type: "vanilla",
        contract_value: "0.001",
        tick_size: "0.5",
        initial_margin: "0.5",
        position_size_limit: 125_000,
        taker_commission_rate: "0.0005",
        quoting_asset: { symbol: "USD" },
        settling_asset: { symbol: "USD" },
      },
      3,
    );
    assert.ok(spec);
    assert.equal(spec?.tradable, true);
    assert.equal(spec?.contractValue, 0.001);
    assert.equal(spec?.tickSize, 0.5);
    assert.equal(spec?.maxExchangeLeverage, 2);
    assert.equal(spec?.positionSizeLimit, 125_000);
    assert.equal(feeBpsFromSpec(spec, 8), 5);
    const prices = alignShortPrices(90_000.2, 91_000.1, 89_000.2, 88_000.8, 0.5);
    assert.equal(prices.entry, 90_000);
    assert.equal(prices.stop, 91_000.5);
    assert.equal(prices.tp1, 89_000);
    assert.equal(prices.tp2, 88_000.5);

    const decision = evaluateRisk(
      proposal({
        symbol: "BTCUSD",
        entry: 90_000,
        stop: 91_000.5,
        tp1: 89_000,
        tp2: 88_000.5,
        qty: 5_000,
        leverage: 10,
        contractValue: 0.001,
        maxExchangeLeverage: spec?.maxExchangeLeverage ?? 1,
        positionSizeLimit: spec?.positionSizeLimit ?? null,
        feeBps: 5,
        slippageBps: 5,
        plannedLoss: 0.01,
      }),
      freshAccount(10_000),
      [],
      10_000,
      DEFAULT_CONFIG,
    );
    assert.ok(decision.approvedQty && decision.approvedQty > 0);
    assert.ok((decision.approvedLeverage ?? 99) <= 2);
    const cost = allInCost({
      entry: 90_000,
      stop: 91_000.5,
      qty: decision.approvedQty ?? 0,
      contractValue: 0.001,
      feeBps: 5,
      slippageBps: 5,
    });
    near(decision.approvedPlannedLoss ?? 0, cost.plannedLoss, 1e-6);
    assert.ok(cost.plannedLoss > cost.priceRisk);
  });
});

describe("partial closes", () => {
  it("allocates entry fees once across TP1, the remainder, and a later stop", () => {
    const account = freshAccount(10_000);
    const opened = openShort({
      id: "part",
      quote: quote({ symbol: "AAAUSD", mark: 100, bid: 100, ask: 100.05, contractValue: 1 }),
      qty: 4,
      leverage: 1,
      stop: 110,
      tp1: 96,
      tp2: 93,
      plannedLoss: 50,
      account,
      now: NOW,
      feeBps: 5,
      slippageBps: 5,
    });
    near(opened.account.cash, 9_599.6);
    near(opened.position.fees, 0.2);
    near(opened.position.slippagePaid, 0.2);

    const first = managePositions(
      [opened.position],
      opened.account,
      new Map([["AAAUSD", quote({ symbol: "AAAUSD", mark: 96, bid: 95.9, ask: 96, contractValue: 1 })]]),
      NOW,
    );
    const mid = first.positions.find((p) => p.id === "part");
    assert.equal(mid?.state, "OPEN");
    assert.equal(mid?.tp1Done, true);
    assert.equal(mid?.qty, 2);
    assert.equal(mid?.stopPrice, mid?.entryPrice);
    const tp1 = first.events.find((event) => event.kind === "TP1");
    assert.ok(tp1);
    near(tp1?.pnl ?? 0, 7.608, 1e-6);
    near(first.account.realizedPnl, 7.608, 1e-6);

    const second = managePositions(
      [mid!],
      first.account,
      new Map([["AAAUSD", quote({ symbol: "AAAUSD", mark: 93, bid: 92.9, ask: 93, contractValue: 1 })]]),
      NOW,
    );
    const flat = second.positions.find((p) => p.id === "part");
    assert.equal(flat?.state, "CLOSED");
    assert.equal(flat?.exitReason, "tp2");
    near(flat?.realizedPnl ?? 0, 21.222, 1e-6);
    near(second.account.realizedPnl, 21.222, 1e-6);
    near(second.account.cash, 10_000 + second.account.realizedPnl, 1e-6);
    near(second.account.feesPaid, 0.389, 1e-6);
    near(flat?.fees ?? 0, 0.389, 1e-6);
    near(flat?.slippagePaid ?? 0, 0.389, 1e-6);
    assert.equal(flat?.entryFeesRemaining, 0);

    const stoppedAfter = managePositions(
      [mid!],
      first.account,
      new Map([["AAAUSD", quote({ symbol: "AAAUSD", mark: 101, bid: 100.8, ask: 101, contractValue: 1 })]]),
      NOW,
    );
    const stopped = stoppedAfter.positions.find((p) => p.id === "part");
    assert.equal(stopped?.exitReason, "stop");
    assert.equal(stopped?.exitPrice, 101);
    const stopFee = stoppedAfter.events.find((event) => event.kind === "STOP")?.fee ?? 0;
    near((stopped?.fees ?? 0) - opened.position.fees - (tp1?.fee ?? 0), stopFee, 1e-6);
    const profiles = new Map<string, TokenProfile>();
    rememberPartial(profiles, mid!, new Date(NOW).toISOString(), tp1?.qty ?? 0, tp1?.pnl ?? 0, tp1?.fee ?? 0, tp1?.slippage ?? 0);
    assert.equal(profiles.get("AAAUSD")?.partialCloses, 1);
    assert.equal(profiles.get("AAAUSD")?.feesPaid, 0);
    if (stopped) rememberClose(profiles, stopped, new Date(NOW).toISOString());
    near(profiles.get("AAAUSD")?.feesPaid ?? 0, stopped?.fees ?? -1, 1e-6);
    assert.match(profiles.get("AAAUSD")?.notes.at(-1)?.detail ?? "", /Planned all-in \$50\.00/);
  });
});

describe("management independence", () => {
  it("covers through a gap and through a wide spread, and does not invent a missing quote", () => {
    const opened = openShort({
      id: "gap",
      quote: quote({ symbol: "AAAUSD", mark: 100, bid: 100, ask: 100.05 }),
      qty: 2,
      leverage: 1,
      stop: 103,
      tp1: 90,
      tp2: 80,
      plannedLoss: 20,
      account: freshAccount(10_000),
      now: NOW,
      feeBps: 5,
      slippageBps: 0,
    });
    const wide = buildManagementQuotes(
      [rawTicker("AAAUSD", 104, 90, 104.2, { turnover_usd: 1 })],
      new Set(["AAAUSD"]),
      NOW,
      DEFAULT_CONFIG.maxDataAgeMs,
    );
    assert.ok((wide.get("AAAUSD")?.spreadBps ?? 0) > DEFAULT_CONFIG.maxSpreadBps);
    const gapped = managePositions([opened.position], opened.account, wide, NOW);
    assert.equal(gapped.positions[0]?.state, "CLOSED");
    assert.equal(gapped.positions[0]?.exitPrice, 104.2);
    assert.equal(gapped.events[0]?.kind, "STOP");

    const missing = buildManagementQuotes(
      [rawTicker("AAAUSD", 104, 103, 104, { timestamp: undefined })],
      new Set(["AAAUSD"]),
      NOW,
      DEFAULT_CONFIG.maxDataAgeMs,
    );
    assert.equal(missing.has("AAAUSD"), false);
    const unverified = managePositions([opened.position], opened.account, missing, NOW);
    assert.equal(unverified.positions[0]?.state, "UNVERIFIED");
    assert.equal(unverified.positions[0]?.exitPrice, null);
    assert.equal(unverified.events.some((event) => event.kind === "STOP"), false);
  });

  it("still stops when fewer than eight names qualify and when discovery throws", async () => {
    const opened = openShort({
      id: "held",
      quote: quote({ symbol: "HELDUSD", mark: 100, bid: 100, ask: 100.05 }),
      qty: 2,
      leverage: 1,
      stop: 103,
      tp1: 90,
      tp2: 80,
      plannedLoss: 30,
      account: freshAccount(10_000),
      now: NOW,
      feeBps: 5,
      slippageBps: 0,
    });
    const book = { account: opened.account, positions: [opened.position], queue: [], profiles: [] };
    const tickers = [
      rawTicker("HELDUSD", 104, 103.6, 104.2),
      rawTicker("ONEUSD", 10, 9.99, 10.01),
      rawTicker("TWOUSD", 11, 10.99, 11.01),
    ];
    let specCalls = 0;
    const startup = await executeDeskCycle({
      config: DEFAULT_CONFIG,
      now: NOW,
      allowDiscovery: false,
      runtime: emptyRuntime(),
      loadBook: async () => book,
      save: async () => undefined,
      fetchTickers: async () => tickers,
      fetchSpecs: async () => {
        specCalls += 1;
        return new Map();
      },
      loadCandles: async () => [],
    });
    assert.equal(specCalls, 0);
    assert.equal(startup.closed[0]?.exitPrice, 104.2);
    assert.equal(startup.health.halt, false);
    assert.equal(startup.health.entriesBlocked, true);
    assert.equal(startup.workflows.discovery.ran, false);

    const saves: Array<string | undefined> = [];
    const failed = await executeDeskCycle({
      config: DEFAULT_CONFIG,
      now: NOW,
      allowDiscovery: true,
      runtime: emptyRuntime(),
      loadBook: async () => book,
      save: async (next) => {
        saves.push(next.positions.find((p) => p.id === "held")?.state);
      },
      fetchTickers: async () => tickers,
      fetchSpecs: async () => indexSpecs(tickers.map((row) => vanillaRow(String(row.symbol))), 3),
      loadCandles: async () => [],
      discoveryRunner: async () => {
        throw new Error("candle feed down");
      },
    });
    assert.deepEqual(saves, ["CLOSED", "CLOSED"]);
    assert.equal(failed.closed[0]?.exitPrice, 104.2);
    assert.equal(failed.health.halt, false);
    assert.equal(failed.account.realizedPnl < 0, true);
    assert.equal(failed.health.entriesBlocked, true);
    assert.match(failed.error ?? "", /candle feed down/);

    const dark = await executeDeskCycle({
      config: DEFAULT_CONFIG,
      now: NOW,
      allowDiscovery: true,
      runtime: emptyRuntime(),
      loadBook: async () => book,
      save: async () => undefined,
      fetchTickers: async () => {
        throw new Error("tickers down");
      },
      fetchSpecs: async () => new Map(),
      loadCandles: async () => [],
    });
    assert.equal(dark.positions[0]?.state, "UNVERIFIED");
    assert.equal(dark.positions[0]?.exitPrice, null);
    assert.equal(dark.health.halt, false);
  });
});

describe("queue", () => {
  it("drops a stale head without blocking a later name, and will not replay a dead setup", () => {
    const queue = [
      queued({ id: "head", symbol: "STALEUSD", stop: 101 }),
      queued({ id: "tail", symbol: "KEEPUSD", stop: 110, tp1: 90 }),
    ];
    const next = dropStaleQueue(
      queue,
      new Map([
        ["STALEUSD", quote({ symbol: "STALEUSD", mark: 102 })],
        ["KEEPUSD", quote({ symbol: "KEEPUSD", mark: 100 })],
      ]),
      NOW,
    );
    assert.equal(next[0]?.status, "DROPPED");
    assert.equal(next[1]?.status, "QUEUED");
    assert.equal(queuedReconfirm(next, proposal({ symbol: "KEEPUSD" }))?.id, "tail");
    assert.equal(queuedReconfirm(next, proposal({ symbol: "KEEPUSD", action: "WAIT" })), null);
  });
});

describe("freshness and health", () => {
  it("treats a missing timestamp as stale and reports the oldest quote", () => {
    const specs = indexSpecs([vanillaRow("AAAUSD"), vanillaRow("BBBUSD")], 3);
    const { eligible, excluded } = selectUniverse(
      [
        rawTicker("AAAUSD", 10, 9.99, 10.01, { timestamp: undefined }),
        rawTicker("BBBUSD", 12, 11.99, 12.01, { timestamp: (NOW - 40_000) * 1000 }),
        rawTicker("CCCUSD", 12, 11.99, 12.01),
      ],
      NOW,
      DEFAULT_CONFIG,
      specs,
    );
    assert.equal(eligible.some((row) => row.symbol === "AAAUSD"), false);
    assert.ok(excluded.some((row) => row.symbol === "AAAUSD" && /timestamp/i.test(row.reason)));
    const aged = [
      quote({ symbol: "OLD", timestampMs: NOW - 50_000 }),
      quote({ symbol: "NEW", timestampMs: NOW - 1_000 }),
    ];
    assert.equal(oldestQuoteAge(aged, NOW), 50_000);
  });

  it("fails health on a stale worker, stale management, unverified opens, or a failed recovery", () => {
    const fresh = {
      ...emptyRuntime(),
      recoveryOk: true,
      heartbeatAt: new Date(NOW).toISOString(),
      lastManagementAt: new Date(NOW).toISOString(),
    };
    assert.equal(
      assessHealth({ runtime: fresh, now: NOW, intervalMs: 60_000, openUnverified: 0, persistenceOk: true }).ok,
      true,
    );
    const heartbeat = assessHealth({
      runtime: { ...fresh, heartbeatAt: new Date(NOW - 10 * 60_000).toISOString() },
      now: NOW,
      intervalMs: 60_000,
      openUnverified: 0,
      persistenceOk: true,
    });
    assert.equal(heartbeat.ok, false);
    assert.match(heartbeat.reasons.join(" "), /heartbeat/i);
    const management = assessHealth({
      runtime: { ...fresh, lastManagementAt: new Date(NOW - 10 * 60_000).toISOString() },
      now: NOW,
      intervalMs: 60_000,
      openUnverified: 0,
      persistenceOk: true,
    });
    assert.match(management.reasons.join(" "), /management/i);
    assert.equal(
      assessHealth({ runtime: fresh, now: NOW, intervalMs: 60_000, openUnverified: 1, persistenceOk: true }).ok,
      false,
    );
    assert.equal(
      assessHealth({ runtime: fresh, now: NOW, intervalMs: 60_000, openUnverified: 0, persistenceOk: false }).ok,
      false,
    );
    assert.equal(
      assessHealth({ runtime: emptyRuntime(), now: NOW, intervalMs: 60_000, openUnverified: 0, persistenceOk: true }).ok,
      false,
    );
  });
});

describe("worker", () => {
  it("runs management before the first discovery cycle and ignores a stopped tick", async () => {
    const phases: string[] = [];
    const ticks: Array<() => void> = [];
    const worker = createDeskWorker({
      intervalMs: 1_000,
      run: async (phase) => {
        phases.push(phase);
      },
      schedule: (cb) => {
        ticks.push(cb);
        return { cancel() {} };
      },
    });
    await worker.start();
    assert.deepEqual(phases, ["manage", "full"]);
    const tick = ticks[0];
    assert.ok(tick);
    tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(phases, ["manage", "full", "full"]);
    worker.stop();
    tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(phases, ["manage", "full", "full"]);
  });
});

