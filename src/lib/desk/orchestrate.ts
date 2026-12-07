import { auditCandidates } from "./agents/auditor.ts";
import { proposeShort } from "./agents/execution.ts";
import {
  listProfiles,
  profilesFrom,
  rememberClose,
  rememberEvaluation,
  rememberOpen,
  rememberPartial,
  rememberRejection,
  rememberSelection,
} from "./agents/memory.ts";
import { analyseRotation } from "./agents/rotation.ts";
import { scanTopThree } from "./agents/scanner.ts";
import { analyseSentiment } from "./agents/sentiment.ts";
import { analyseTechnical, type CandleSet } from "./agents/technical.ts";
import { DeskGraph } from "./graph.ts";
import { managePositions, openShort } from "./paper.ts";
import { equityOf, evaluateRisk, openPositions } from "./risk.ts";
import type {
  Account,
  DeskConfig,
  GraphTrace,
  ManagementEvent,
  PaperPosition,
  QueuedProposal,
  Quote,
  RiskDecision,
  SentimentReport,
  TokenProfile,
  TradeProposal,
} from "./types.ts";

export type CandleLoader = (symbol: string, resolution: "15m" | "1h" | "4h") => Promise<
  import("./types.ts").Candle[]
>;

export type Book = {
  account: Account;
  positions: PaperPosition[];
  queue: QueuedProposal[];
  profiles: TokenProfile[];
};

export type CycleResult = {
  book: Book;
  sentiment: SentimentReport | null;
  rotation: import("./types.ts").RotationReport | null;
  scanner: import("./types.ts").ScannerReport | null;
  selection: import("./types.ts").SelectionReport | null;
  technical: import("./types.ts").TechnicalReport | null;
  proposal: TradeProposal | null;
  risk: RiskDecision | null;
  events: ManagementEvent[];
  disagreements: string[];
  traces: GraphTrace[];
  warnings: string[];
  error: string | null;
  openedId: string | null;
  entriesBlocked: boolean;
  discoveryRan: boolean;
};

function quoteMap(quotes: Quote[]): Map<string, Quote> {
  return new Map(quotes.map((q) => [q.symbol, q]));
}

export async function runDiscovery(input: {
  quotes: Quote[];
  profiles: Map<string, TokenProfile>;
  config: DeskConfig;
  account: Account;
  equity: number;
  now: number;
  loadCandles: CandleLoader;
}): Promise<{
  sentiment: SentimentReport;
  rotation: CycleResult["rotation"];
  scanner: CycleResult["scanner"];
  selection: CycleResult["selection"];
  technical: CycleResult["technical"];
  proposal: TradeProposal;
  disagreements: string[];
  traces: GraphTrace[];
}> {
  const bySymbol = quoteMap(input.quotes);
  const graph = new DeskGraph({ quotes: input.quotes }, "discovery");
  const sentiment = await graph.step("agent1-sentiment", 2_000, () =>
    analyseSentiment(input.quotes, input.now),
  );
  const rotation = await graph.step("agent2-rotation", 2_000, () =>
    analyseRotation(input.quotes, sentiment, input.now),
  );
  const scanner = await graph.step("agent3-scanner", 2_000, () =>
    scanTopThree(input.quotes, sentiment, rotation, input.config.minScannerScore, input.now),
  );
  const at = new Date(input.now).toISOString();
  for (const row of rotation.weakening) {
    const quote = bySymbol.get(row.symbol);
    rememberEvaluation(input.profiles, row.symbol, at, row.change24h, quote?.spreadBps ?? row.spreadBps);
  }
  for (const candidate of scanner.candidates) {
    if (!rotation.weakening.some((w) => w.symbol === candidate.symbol)) {
      rememberEvaluation(input.profiles, candidate.symbol, at, candidate.change24h, candidate.spreadBps);
    }
  }
  const selection = await graph.step("agent4-auditor", 2_000, () =>
    auditCandidates(scanner, sentiment, rotation, input.profiles, bySymbol, input.config.minAuditScore, input.now),
  );
  for (const card of selection.cards) {
    if (!card.passed) {
      const quote = bySymbol.get(card.symbol);
      rememberRejection(
        input.profiles,
        card.symbol,
        at,
        card.warnings.join(" ") || "Failed trap audit.",
        quote?.change24h ?? null,
        quote?.spreadBps ?? null,
      );
    }
  }
  if (selection.symbol) rememberSelection(input.profiles, selection.symbol, at, selection.why);

  let technical: CycleResult["technical"] = null;
  if (selection.decision === "SELECT" && selection.symbol) {
    const symbol = selection.symbol;
    technical = await graph.step("agent5-technical", 8_000, async () => {
      const loaded = await graph.parallel("candles-15m-1h-4h", 8_000, {
        m15: () => input.loadCandles(symbol, "15m"),
        h1: () => input.loadCandles(symbol, "1h"),
        h4: () => input.loadCandles(symbol, "4h"),
      });
      const quote = bySymbol.get(symbol);
      if (!quote) {
        return analyseTechnical(
          {
            symbol,
            mark: 0,
            productId: 0,
            bid: 0,
            ask: 0,
            change24h: 0,
            turnoverUsd: 0,
            oiUsd: 0,
            oiChange6hUsd: 0,
            volume: 0,
            high24: 0,
            low24: 0,
            funding: 0,
            timestampMs: input.now,
            contractValue: 1,
            tickSize: 0,
            description: "",
            tags: [],
            spreadBps: 0,
            notionalType: "unknown",
            maxExchangeLeverage: 1,
            positionSizeLimit: null,
            minOrderSize: 1,
            tradable: false,
            tradableReason: "missing quote",
            feeBps: 0,
          },
          { m15: [], h1: [], h4: [] },
          input.now,
        );
      }
      const set: CandleSet = loaded;
      return analyseTechnical(quote, set, input.now);
    });
  }

  const selectedQuote = selection.symbol ? bySymbol.get(selection.symbol) ?? null : null;
  const proposal = await graph.step("agent6-proposal", 2_000, () =>
    proposeShort(
      technical,
      selectedQuote,
      input.account,
      input.equity,
      input.config,
      selection.symbol ? input.profiles.get(selection.symbol) : undefined,
      input.now,
    ),
  );

  const disagreements: string[] = [];
  if (scanner.candidates[0] && selection.symbol && scanner.candidates[0].symbol !== selection.symbol) {
    disagreements.push(
      `Agent 3 ranked ${scanner.candidates[0].symbol} first. Agent 4 selected ${selection.symbol} after the trap audit.`,
    );
  }
  if (selection.decision === "SELECT" && proposal.action !== "ENTER_SHORT") {
    disagreements.push(`Agent 4 selected ${selection.symbol}, but Agent 6 will not enter (${proposal.action}).`);
  }
  if (sentiment.sentiment === "BULLISH" && proposal.action === "ENTER_SHORT") {
    disagreements.push(
      "Agent 1 reads a bullish tape. Agent 6 is still proposing an independent short. The risk engine must accept that divergence.",
    );
  }

  return { sentiment, rotation, scanner, selection, technical, proposal, disagreements, traces: graph.traces };
}

function queueFrom(proposal: TradeProposal, now: number, reason: string, n: number): QueuedProposal | null {
  if (
    proposal.symbol == null ||
    proposal.entry == null ||
    proposal.stop == null ||
    proposal.tp1 == null ||
    proposal.tp2 == null ||
    proposal.contractValue == null
  ) {
    return null;
  }
  return {
    id: `queue-${now.toString(36)}-${n}`,
    symbol: proposal.symbol,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 15 * 60_000).toISOString(),
    entry: proposal.entry,
    stop: proposal.stop,
    tp1: proposal.tp1,
    tp2: proposal.tp2,
    contractValue: proposal.contractValue,
    reason,
    status: "QUEUED",
  };
}

/** Drop every stale or expired queued name. A bad head does not freeze the rest. */
export function dropStaleQueue(
  queue: QueuedProposal[],
  quotes: Map<string, Quote>,
  now: number,
): QueuedProposal[] {
  return queue.map((item) => {
    if (item.status !== "QUEUED") return item;
    if (Date.parse(item.expiresAt) < now) return { ...item, status: "EXPIRED" as const };
    const quote = quotes.get(item.symbol);
    const stale = !quote || !(quote.mark > 0) || quote.mark >= item.stop || quote.mark <= item.tp1;
    if (!stale) return item;
    return { ...item, status: "DROPPED" as const, reason: "Stale versus the fresh mark." };
  });
}

/**
 * A queued symbol is eligible only when this cycle's proposal is a fresh
 * ENTER_SHORT for that same symbol. Stored queue prices are not replayed.
 * The match can be any queued row, not only the first.
 */
export function queuedReconfirm(queue: QueuedProposal[], proposal: TradeProposal): QueuedProposal | null {
  return (
    queue.find(
      (item) => item.status === "QUEUED" && proposal.action === "ENTER_SHORT" && proposal.symbol === item.symbol,
    ) ?? null
  );
}

export async function orchestrate(input: {
  quotes: Quote[];
  managementQuotes?: Map<string, Quote>;
  book: Book;
  config: DeskConfig;
  now: number;
  loadCandles: CandleLoader;
  allowDiscovery?: boolean;
  blockEntries?: boolean;
  blockReason?: string;
  /** When false, an approved short is not paper-filled. Used only while a live trial owns execution. */
  paperFill?: boolean;
  onManaged?: (book: Book) => Promise<void>;
  discoveryRunner?: typeof runDiscovery;
}): Promise<CycleResult> {
  const profiles = profilesFrom(input.book.profiles);
  const warnings: string[] = [];
  const allowDiscovery = input.allowDiscovery !== false;
  const paperFill = input.paperFill !== false;
  if (input.config.liveRequested) {
    warnings.push("LIVE_TRADING_ENABLED was requested and ignored. Live orders require a manually armed trial, not this flag.");
  }
  const manageGraph = new DeskGraph(input.book, "management");
  let openedId: string | null = null;
  const managementQuotes = input.managementQuotes ?? quoteMap(input.quotes);
  let managedBook: Book | null = null;
  let managementEvents: ManagementEvent[] = [];
  try {
    const discover = input.discoveryRunner ?? runDiscovery;
    const discoveryPromise = allowDiscovery
      ? Promise.resolve().then(() =>
          discover({
            quotes: input.quotes,
            profiles,
            config: input.config,
            account: input.book.account,
            equity: equityOf(input.book.account, input.book.positions),
            now: input.now,
            loadCandles: input.loadCandles,
          }),
        )
      : Promise.resolve(null);
    const management = await manageGraph.step("agent6-manage-open-shorts", 2_000, () =>
      managePositions(input.book.positions, input.book.account, managementQuotes, input.now),
    );
    warnings.push(...management.warnings);
    const at = new Date(input.now).toISOString();
    for (const event of management.events) {
      if (event.kind === "TP1") {
        const stillOpen = management.positions.find((p) => p.id === event.positionId && p.state !== "CLOSED");
        const closed = management.positions.find((p) => p.id === event.positionId && p.state === "CLOSED");
        if (stillOpen) rememberPartial(profiles, stillOpen, at, event.qty, event.pnl, event.fee, event.slippage);
        if (closed) rememberClose(profiles, closed, at);
      } else if (event.kind === "STOP" || event.kind === "TP2") {
        const closed = management.positions.find((p) => p.id === event.positionId && p.state === "CLOSED");
        if (closed) rememberClose(profiles, closed, at);
      }
    }
    let account = management.account;
    let positions = management.positions;
    const equity = equityOf(account, positions);
    if (equity > account.peakEquity) account = { ...account, peakEquity: equity };
    const managedBookNext: Book = {
      account,
      positions,
      queue: input.book.queue,
      profiles: listProfiles(profiles),
    };
    managedBook = managedBookNext;
    managementEvents = management.events;
    if (input.onManaged) await input.onManaged(managedBookNext);

    if (!allowDiscovery) {
      return {
        book: managedBookNext,
        sentiment: null,
        rotation: null,
        scanner: null,
        selection: null,
        technical: null,
        proposal: null,
        risk: {
          outcome: "WAIT",
          reasons: ["Startup management pass. New entries stay off until this pass has been saved."],
          approvedQty: null,
          approvedLeverage: null,
          approvedMargin: null,
          approvedPlannedLoss: null,
          queue: false,
        },
        events: management.events,
        disagreements: [],
        traces: manageGraph.traces,
        warnings,
        error: null,
        openedId: null,
        entriesBlocked: true,
        discoveryRan: false,
      };
    }

    let discovery: Awaited<ReturnType<typeof runDiscovery>> | null = null;
    try {
      discovery = await discoveryPromise;
    } catch (error) {
      const message = error instanceof Error ? error.message : "discovery failed";
      warnings.push(message);
      return {
        book: managedBookNext,
        sentiment: null,
        rotation: null,
        scanner: null,
        selection: null,
        technical: null,
        proposal: null,
        risk: {
          outcome: "WAIT",
          reasons: [`Discovery failed. Open shorts were still managed. New entries are blocked. ${message}`],
          approvedQty: null,
          approvedLeverage: null,
          approvedMargin: null,
          approvedPlannedLoss: null,
          queue: false,
        },
        events: management.events,
        disagreements: [],
        traces: manageGraph.traces,
        warnings,
        error: message,
        openedId: null,
        entriesBlocked: true,
        discoveryRan: false,
      };
    }
    if (!discovery) {
      return {
        book: managedBookNext,
        sentiment: null,
        rotation: null,
        scanner: null,
        selection: null,
        technical: null,
        proposal: null,
        risk: null,
        events: management.events,
        disagreements: [],
        traces: manageGraph.traces,
        warnings,
        error: "Discovery returned nothing.",
        openedId: null,
        entriesBlocked: true,
        discoveryRan: false,
      };
    }

    const bySymbol = quoteMap(input.quotes);
    const queueQuotes = new Map(managementQuotes);
    for (const [symbol, quote] of bySymbol) queueQuotes.set(symbol, quote);
    let queue = dropStaleQueue(input.book.queue, queueQuotes, input.now);
    let risk: RiskDecision | null = null;
    const disagreements = [...discovery.disagreements];
    const blockEntries = input.blockEntries === true;

    if (blockEntries) {
      risk = {
        outcome: "WAIT",
        reasons: [input.blockReason ?? "New entries are blocked."],
        approvedQty: null,
        approvedLeverage: null,
        approvedMargin: null,
        approvedPlannedLoss: null,
        queue: false,
      };
    } else {
      const queuedMatch = queuedReconfirm(queue, discovery.proposal);
      if (
        queuedMatch &&
        discovery.proposal.symbol &&
        openPositions(positions).length < input.config.maxPositions &&
        !account.halted
      ) {
        const quote = bySymbol.get(queuedMatch.symbol);
        const decision = quote
          ? evaluateRisk(discovery.proposal, account, positions, equityOf(account, positions), input.config)
          : null;
        if (
          paperFill &&
          quote &&
          decision &&
          (decision.outcome === "APPROVE" || decision.outcome === "APPROVE_WITH_REDUCED_SIZE") &&
          decision.approvedQty &&
          decision.approvedLeverage &&
          discovery.proposal.stop != null &&
          discovery.proposal.tp1 != null &&
          discovery.proposal.tp2 != null
        ) {
          const opened = openShort({
            id: `pos-${input.now.toString(36)}-q`,
            quote,
            qty: decision.approvedQty,
            leverage: decision.approvedLeverage,
            stop: discovery.proposal.stop,
            tp1: discovery.proposal.tp1,
            tp2: discovery.proposal.tp2,
            plannedLoss: decision.approvedPlannedLoss ?? discovery.proposal.plannedLoss ?? 0,
            account,
            now: input.now,
            feeBps: discovery.proposal.feeBps ?? input.config.feeBps,
            slippageBps: discovery.proposal.slippageBps ?? input.config.slippageBps,
          });
          account = opened.account;
          positions = [...positions, opened.position];
          openedId = opened.position.id;
          rememberOpen(profiles, queuedMatch.symbol);
          queue = queue.map((item) =>
            item.id === queuedMatch.id ? { ...item, status: "CONSUMED" as const } : item,
          );
          risk = decision;
          disagreements.push(`Queued ${queuedMatch.symbol} was reconfirmed by this cycle and opened on paper.`);
        }
      }

      const freshRisk =
        risk == null
          ? evaluateRisk(discovery.proposal, account, positions, equityOf(account, positions), input.config)
          : null;
      if (freshRisk) risk = freshRisk;
      if (risk?.outcome === "HALT_TRADING") {
        account = {
          ...account,
          halted: true,
          haltReason: risk.reasons[0] ?? "Risk engine halted new shorts.",
        };
      }
      if (
        openedId == null &&
        paperFill &&
        risk &&
        (risk.outcome === "APPROVE" || risk.outcome === "APPROVE_WITH_REDUCED_SIZE") &&
        discovery.proposal.symbol &&
        discovery.proposal.stop != null &&
        discovery.proposal.tp1 != null &&
        discovery.proposal.tp2 != null &&
        risk.approvedQty &&
        risk.approvedLeverage
      ) {
        const quote = bySymbol.get(discovery.proposal.symbol);
        if (quote && !openPositions(positions).some((p) => p.symbol === quote.symbol)) {
          const opened = openShort({
            id: `pos-${input.now.toString(36)}-n`,
            quote,
            qty: risk.approvedQty,
            leverage: risk.approvedLeverage,
            stop: discovery.proposal.stop,
            tp1: discovery.proposal.tp1,
            tp2: discovery.proposal.tp2,
            plannedLoss: risk.approvedPlannedLoss ?? discovery.proposal.plannedLoss ?? 0,
            account,
            now: input.now,
            feeBps: discovery.proposal.feeBps ?? input.config.feeBps,
            slippageBps: discovery.proposal.slippageBps ?? input.config.slippageBps,
          });
          account = opened.account;
          positions = [...positions, opened.position];
          openedId = opened.position.id;
          rememberOpen(profiles, quote.symbol);
        }
      } else if (risk?.queue && discovery.proposal.action === "ENTER_SHORT") {
        const item = queueFrom(discovery.proposal, input.now, risk.reasons[0] ?? "Capacity.", queue.length);
        if (item) queue = [...queue.filter((q) => q.status !== "QUEUED" || q.symbol !== item.symbol), item];
        disagreements.push(`Risk engine queued ${discovery.proposal.symbol} instead of opening it.`);
      } else if (
        risk &&
        discovery.proposal.action === "ENTER_SHORT" &&
        (risk.outcome === "REJECT" || risk.outcome === "HALT_TRADING")
      ) {
        disagreements.push(`Agent 6 proposed ${discovery.proposal.symbol}. Risk engine ${risk.outcome}.`);
      }
    }

    const markedEquity = equityOf(account, positions);
    if (markedEquity > account.peakEquity) account = { ...account, peakEquity: markedEquity };

    return {
      book: { account, positions, queue, profiles: listProfiles(profiles) },
      sentiment: discovery.sentiment,
      rotation: discovery.rotation,
      scanner: discovery.scanner,
      selection: discovery.selection,
      technical: discovery.technical,
      proposal: discovery.proposal,
      risk,
      events: management.events,
      disagreements,
      traces: [...manageGraph.traces, ...discovery.traces],
      warnings,
      error: null,
      openedId,
      entriesBlocked: blockEntries,
      discoveryRan: true,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "cycle failed";
    return {
      book: managedBook ?? {
        account: input.book.account,
        positions: input.book.positions,
        queue: input.book.queue,
        profiles: listProfiles(profiles),
      },
      sentiment: null,
      rotation: null,
      scanner: null,
      selection: null,
      technical: null,
      proposal: null,
      risk: {
        outcome: "WAIT",
        reasons: [message],
        approvedQty: null,
        approvedLeverage: null,
        approvedMargin: null,
        approvedPlannedLoss: null,
        queue: false,
      },
      events: managementEvents,
      disagreements: [],
      traces: manageGraph.traces,
      warnings,
      error: message,
      openedId: null,
      entriesBlocked: true,
      discoveryRan: false,
    };
  }
}