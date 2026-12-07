/** Typed contracts shared by the seven agents, the risk engine, and the desk UI. */

export type SentimentLabel =
  | "BULLISH"
  | "BEARISH"
  | "NEUTRAL"
  | "HIGH_VOLATILITY"
  | "UNCERTAIN";

export type SetupClass =
  | "CONFIRMED_SHORT_SETUP"
  | "DEVELOPING_SHORT_SETUP"
  | "INVALID_SETUP"
  | "NO_TRADE";

export type SelectionDecision = "SELECT" | "REJECT_ALL" | "WAIT";

export type TradeAction = "ENTER_SHORT" | "WAIT" | "REJECT";

export type RiskOutcome =
  | "APPROVE"
  | "APPROVE_WITH_REDUCED_SIZE"
  | "WAIT"
  | "REJECT"
  | "HALT_TRADING";

export type Candle = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

export type Quote = {
  symbol: string;
  productId: number;
  mark: number;
  bid: number;
  ask: number;
  change24h: number;
  turnoverUsd: number;
  oiUsd: number;
  oiChange6hUsd: number;
  volume: number;
  high24: number;
  low24: number;
  funding: number;
  timestampMs: number;
  contractValue: number;
  tickSize: number;
  description: string;
  tags: string[];
  spreadBps: number;
};

export type Exclusion = { symbol: string; reason: string };

export type DeskConfig = {
  /** Hard-locked. The process cannot place live orders. */
  liveTradingEnabled: false;
  liveRequested: boolean;
  apiBase: string;
  startingEquity: number;
  maxPositions: number;
  maxLeverage: number;
  maxMarginUtil: number;
  maxRiskFrac: number;
  minRiskFrac: number;
  haltDrawdown: number;
  minTurnoverUsd: number;
  maxSpreadBps: number;
  maxDataAgeMs: number;
  feeBps: number;
  minScannerScore: number;
  minAuditScore: number;
};

export const DEFAULT_CONFIG: DeskConfig = {
  liveTradingEnabled: false,
  liveRequested: false,
  apiBase: "https://api.india.delta.exchange",
  startingEquity: 10_000,
  maxPositions: 2,
  maxLeverage: 3,
  maxMarginUtil: 0.4,
  maxRiskFrac: 0.012,
  minRiskFrac: 0.0015,
  haltDrawdown: 0.12,
  minTurnoverUsd: 75_000,
  maxSpreadBps: 45,
  maxDataAgeMs: 180_000,
  feeBps: 5,
  minScannerScore: 1,
  minAuditScore: 2.5,
};

export function resolveConfig(
  env: Record<string, string | undefined>,
): DeskConfig {
  const base = env.DELTA_API_BASE?.trim();
  return {
    ...DEFAULT_CONFIG,
    apiBase: base && base.startsWith("https://") ? base : DEFAULT_CONFIG.apiBase,
    liveTradingEnabled: false,
    liveRequested: env.LIVE_TRADING_ENABLED === "true",
  };
}

export type SentimentReport = {
  agent: "sentiment";
  sentiment: SentimentLabel;
  confidence: number;
  conditions: string[];
  warnings: string[];
  evidence: {
    sample: number;
    medianChange: number;
    upBreadth: number;
    downBreadth: number;
    dispersion: number;
    btcUsedAsBenchmark: false;
    ethUsedAsBenchmark: false;
  };
  analysedAt: string;
};

export type ShiftRow = {
  symbol: string;
  change24h: number;
  residual: number;
  turnoverUsd: number;
  oiChange6hUsd: number;
  spreadBps: number;
  mark: number;
  flag: "INDEPENDENT_WEAKNESS" | "RELATIVE_STRENGTH";
  reason: string;
};

export type RotationReport = {
  agent: "rotation";
  weakening: ShiftRow[];
  relativeStrength: ShiftRow[];
  analysedAt: string;
};

export type ScannerCandidate = {
  symbol: string;
  mark: number;
  change24h: number;
  turnoverUsd: number;
  oiUsd: number;
  spreadBps: number;
  score: number;
  liquidityNote: string;
  why: string;
  risks: string[];
  quoteTimestamp: string;
  dataAgeMs: number;
};

export type ScannerReport = {
  agent: "scanner";
  candidates: ScannerCandidate[];
  scanned: number;
  analysedAt: string;
};

export type MemoryNote = {
  at: string;
  kind:
    | "stopped_out"
    | "stopped_without_followthrough"
    | "squeeze_like"
    | "target_paid"
    | "rejected"
    | "selected"
    | "evaluated";
  detail: string;
  change24h: number | null;
  spreadBps: number | null;
};

export type TokenProfile = {
  symbol: string;
  evaluations: number;
  selections: number;
  rejections: number;
  shortsOpened: number;
  shortsClosed: number;
  wins: number;
  losses: number;
  failedFollowthroughs: number;
  squeezeLike: number;
  realizedPnl: number;
  notes: MemoryNote[];
};

export type AuditCard = {
  symbol: string;
  adjustedScore: number;
  rawScore: number;
  memoryPenalty: number;
  warnings: string[];
  passed: boolean;
};

export type SelectionReport = {
  agent: "auditor";
  decision: SelectionDecision;
  symbol: string | null;
  why: string;
  comparedWith: string;
  cards: AuditCard[];
  analysedAt: string;
};

export type TechnicalReport = {
  agent: "technical";
  symbol: string;
  mark: number;
  classification: SetupClass;
  structure: string[];
  entryConditions: string[];
  confirmation: string[];
  invalidation: string[];
  rejectReasons: string[];
  atr: number | null;
  rsi15: number | null;
  analysedAt: string;
};

export type TradeProposal = {
  agent: "execution";
  action: TradeAction;
  symbol: string | null;
  entry: number | null;
  stop: number | null;
  invalidation: number | null;
  tp1: number | null;
  tp2: number | null;
  qty: number | null;
  leverage: number | null;
  margin: number | null;
  plannedLoss: number | null;
  fees: number | null;
  slippageUsd: number | null;
  riskReward: number | null;
  contractValue: number | null;
  riskFrac: number | null;
  reasons: string[];
  management: string[];
  analysedAt: string;
};

export type RiskDecision = {
  outcome: RiskOutcome;
  reasons: string[];
  approvedQty: number | null;
  approvedLeverage: number | null;
  approvedMargin: number | null;
  approvedPlannedLoss: number | null;
  queue: boolean;
};

export type Account = {
  cash: number;
  realizedPnl: number;
  peakEquity: number;
  halted: boolean;
  haltReason: string | null;
  feesPaid: number;
};

export type PaperPosition = {
  id: string;
  symbol: string;
  side: "SHORT";
  state: "OPEN" | "CLOSED";
  qty: number;
  leverage: number;
  entryPrice: number;
  stopPrice: number;
  tp1: number;
  tp2: number;
  tp1Done: boolean;
  margin: number;
  plannedLoss: number;
  openedAt: string;
  closedAt: string | null;
  exitPrice: number | null;
  exitReason: string | null;
  realizedPnl: number;
  fees: number;
  mfeUsd: number;
  maeUsd: number;
  markPrice: number;
  unrealizedPnl: number;
  contractValue: number;
  source: "paper";
  exchangeConfirmed: false;
};

export type ManagementEvent = {
  positionId: string;
  symbol: string;
  kind: "MARK" | "STOP" | "TP1" | "TP2" | "FLATTEN";
  detail: string;
  pnl: number;
};

export type QueuedProposal = {
  id: string;
  symbol: string;
  createdAt: string;
  expiresAt: string;
  entry: number;
  stop: number;
  tp1: number;
  tp2: number;
  contractValue: number;
  reason: string;
  status: "QUEUED" | "CONSUMED" | "EXPIRED" | "DROPPED";
};

export type GraphTrace = {
  workflow: "management" | "discovery";
  node: string;
  ok: boolean;
  ms: number;
  error?: string;
};

export type AgentCard = {
  id: "1" | "2" | "3" | "4" | "5" | "6" | "7";
  name: string;
  state: "DONE" | "IDLE" | "BLOCKED" | "MANAGING";
  summary: string;
};

export type DeskView = {
  cold: boolean;
  generatedAt: string;
  source: string;
  liveTradingEnabled: false;
  liveRequested: boolean;
  workflows: {
    management: { ran: boolean; summary: string };
    discovery: { ran: boolean; summary: string };
  };
  health: {
    ok: boolean;
    halt: boolean;
    haltReason: string | null;
    universe: number;
    excluded: number;
    warnings: string[];
    dataAgeMs: number | null;
  };
  account: {
    cash: number;
    equity: number;
    realizedPnl: number;
    unrealizedPnl: number;
    peakEquity: number;
    marginUsed: number;
    drawdownPct: number;
    feesPaid: number;
    startingEquity: number;
  };
  sentiment: SentimentReport | null;
  shifts: ShiftRow[];
  relativeStrength: ShiftRow[];
  topThree: ScannerCandidate[];
  agents: AgentCard[];
  selection: SelectionReport | null;
  technical: TechnicalReport | null;
  proposal: TradeProposal | null;
  risk: RiskDecision | null;
  positions: PaperPosition[];
  closed: PaperPosition[];
  queue: QueuedProposal[];
  memory: TokenProfile[];
  disagreements: string[];
  traces: GraphTrace[];
  excludedSample: Exclusion[];
  error: string | null;
};

export type ClosedStats = {
  trades: number;
  wins: number;
  losses: number;
  realized: number;
};
