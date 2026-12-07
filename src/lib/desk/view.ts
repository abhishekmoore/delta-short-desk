import { equityOf, marginUsed, unrealizedOf } from "./risk.ts";
import type { CycleResult } from "./orchestrate.ts";
import type { AgentCard, DeskConfig, DeskView, Exclusion } from "./types.ts";

const AGENT_NAMES: AgentCard[] = [
  { id: "1", name: "Sentiment", state: "IDLE", summary: "Waiting for a cycle." },
  { id: "2", name: "Rotation", state: "IDLE", summary: "Waiting for a cycle." },
  { id: "3", name: "Top three", state: "IDLE", summary: "Waiting for a cycle." },
  { id: "4", name: "Trap audit", state: "IDLE", summary: "Waiting for a cycle." },
  { id: "5", name: "Technical", state: "IDLE", summary: "Waiting for a cycle." },
  { id: "6", name: "Execution", state: "IDLE", summary: "Waiting for a cycle." },
  { id: "7", name: "Memory", state: "IDLE", summary: "No token history recorded yet." },
];

export function coldView(config: DeskConfig): DeskView {
  return {
    cold: true,
    generatedAt: new Date().toISOString(),
    source: config.apiBase,
    liveTradingEnabled: false,
    liveRequested: config.liveRequested,
    workflows: {
      management: { ran: false, summary: "No open short to manage yet." },
      discovery: { ran: false, summary: "Discovery has not read Delta yet." },
    },
    health: {
      ok: true,
      halt: false,
      haltReason: null,
      universe: 0,
      excluded: 0,
      warnings: ["Paper only. The desk has not placed a cycle yet."],
      dataAgeMs: null,
    },
    account: {
      cash: config.startingEquity,
      equity: config.startingEquity,
      realizedPnl: 0,
      unrealizedPnl: 0,
      peakEquity: config.startingEquity,
      marginUsed: 0,
      drawdownPct: 0,
      feesPaid: 0,
      startingEquity: config.startingEquity,
    },
    sentiment: null,
    shifts: [],
    relativeStrength: [],
    topThree: [],
    agents: AGENT_NAMES,
    selection: null,
    technical: null,
    proposal: null,
    risk: null,
    positions: [],
    closed: [],
    queue: [],
    memory: [],
    disagreements: [],
    traces: [],
    excludedSample: [],
    error: null,
  };
}

export function buildView(input: {
  result: CycleResult;
  config: DeskConfig;
  universe: number;
  excluded: Exclusion[];
  now: number;
  dataAgeMs: number | null;
}): DeskView {
  const { result, config } = input;
  const equity = equityOf(result.book.account, result.book.positions);
  const unrealized = unrealizedOf(result.book.positions);
  const drawdown =
    result.book.account.peakEquity > 0
      ? Math.max(0, (result.book.account.peakEquity - equity) / result.book.account.peakEquity)
      : 0;
  const open = result.book.positions.filter((p) => p.state === "OPEN");
  const closed = result.book.positions.filter((p) => p.state === "CLOSED").slice(-12).reverse();
  const agents: AgentCard[] = [
    {
      id: "1",
      name: "Sentiment",
      state: result.sentiment ? "DONE" : "BLOCKED",
      summary: result.sentiment
        ? `${result.sentiment.sentiment} · confidence ${result.sentiment.confidence}`
        : "No sentiment this cycle.",
    },
    {
      id: "2",
      name: "Rotation",
      state: result.rotation ? "DONE" : "BLOCKED",
      summary: result.rotation
        ? `${result.rotation.weakening.length} independent weak names.`
        : "Rotation did not run.",
    },
    {
      id: "3",
      name: "Top three",
      state: result.scanner ? "DONE" : "BLOCKED",
      summary: result.scanner
        ? result.scanner.candidates.map((c) => c.symbol).join(", ") || "No name cleared the score."
        : "Scanner did not run.",
    },
    {
      id: "4",
      name: "Trap audit",
      state: result.selection ? "DONE" : "BLOCKED",
      summary: result.selection
        ? `${result.selection.decision}${result.selection.symbol ? ` · ${result.selection.symbol}` : ""}`
        : "Auditor did not run.",
    },
    {
      id: "5",
      name: "Technical",
      state: result.technical ? "DONE" : result.selection?.decision === "SELECT" ? "BLOCKED" : "IDLE",
      summary: result.technical
        ? result.technical.classification
        : "Runs only after one token is selected.",
    },
    {
      id: "6",
      name: "Execution",
      state: open.length > 0 ? "MANAGING" : result.proposal ? "DONE" : "IDLE",
      summary: open.length
        ? `Managing ${open.map((p) => p.symbol).join(", ")}. New idea: ${result.proposal?.action ?? "none"}.`
        : (result.proposal?.action ?? "No proposal."),
    },
    {
      id: "7",
      name: "Memory",
      state: "DONE",
      summary: `${result.book.profiles.length} token profiles from recorded decisions only.`,
    },
  ];

  return {
    cold: false,
    generatedAt: new Date(input.now).toISOString(),
    source: config.apiBase,
    liveTradingEnabled: false,
    liveRequested: config.liveRequested,
    workflows: {
      management: {
        ran: true,
        summary:
          result.events.length > 0
            ? result.events.map((e) => `${e.symbol} ${e.kind}`).slice(0, 4).join(" · ")
            : open.length
              ? "Open shorts marked. No exit fired."
              : "No open short. Management still ran.",
      },
      discovery: {
        ran: result.error == null || result.sentiment != null,
        summary: result.scanner
          ? `Scanned ${result.scanner.scanned}. Returned ${result.scanner.candidates.length}.`
          : result.error
            ? "Discovery failed. Management still applied."
            : "Discovery ran.",
      },
    },
    health: {
      ok: result.error == null && !result.book.account.halted,
      halt: result.book.account.halted || result.risk?.outcome === "HALT_TRADING",
      haltReason: result.book.account.haltReason,
      universe: input.universe,
      excluded: input.excluded.length,
      warnings: result.warnings,
      dataAgeMs: input.dataAgeMs,
    },
    account: {
      cash: result.book.account.cash,
      equity,
      realizedPnl: result.book.account.realizedPnl,
      unrealizedPnl: unrealized,
      peakEquity: result.book.account.peakEquity,
      marginUsed: marginUsed(result.book.positions),
      drawdownPct: drawdown,
      feesPaid: result.book.account.feesPaid,
      startingEquity: config.startingEquity,
    },
    sentiment: result.sentiment,
    shifts: result.rotation?.weakening ?? [],
    relativeStrength: result.rotation?.relativeStrength ?? [],
    topThree: result.scanner?.candidates ?? [],
    agents,
    selection: result.selection,
    technical: result.technical,
    proposal: result.proposal,
    risk: result.risk,
    positions: open,
    closed,
    queue: result.book.queue.filter((q) => q.status === "QUEUED" || q.status === "CONSUMED").slice(-8),
    memory: result.book.profiles.slice(0, 12),
    disagreements: result.disagreements,
    traces: result.traces,
    excludedSample: input.excluded.slice(0, 8),
    error: result.error,
  };
}
