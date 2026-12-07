import type { Book, CandleLoader } from "./orchestrate.ts";
import { orchestrate, runDiscovery } from "./orchestrate.ts";
import type { ContractSpec } from "./specs.ts";
import { emptyRuntime } from "./health.ts";
import { freshAccount } from "./paper.ts";
import type { DeskConfig, DeskView, RuntimeSnapshot } from "./types.ts";
import { buildManagementQuotes, oldestQuoteAge, selectUniverse, type RawTicker } from "./universe.ts";
import { buildView, coldView } from "./view.ts";

export type CycleSave = (book: Book, view: DeskView, runtime: RuntimeSnapshot) => Promise<void>;

export async function executeDeskCycle(input: {
  config: DeskConfig;
  now: number;
  allowDiscovery: boolean;
  runtime: RuntimeSnapshot;
  loadBook: () => Promise<Book>;
  save: CycleSave;
  fetchTickers: () => Promise<RawTicker[]>;
  fetchSpecs: () => Promise<Map<string, ContractSpec>>;
  loadCandles: CandleLoader;
  discoveryRunner?: typeof runDiscovery;
  paperFill?: boolean;
}): Promise<DeskView> {
  const runtime: RuntimeSnapshot = {
    ...emptyRuntime(),
    ...input.runtime,
    heartbeatAt: new Date(input.now).toISOString(),
    cycleStatus: input.allowDiscovery ? "running" : "startup-management",
  };
  let book: Book;
  try {
    book = await input.loadBook();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not load the paper book.";
    runtime.recoveryOk = false;
    runtime.entriesBlocked = true;
    runtime.cycleStatus = "recovery_failed";
    runtime.detail = message;
    const view = failedView(input.config, input.now, runtime, message, null);
    return view;
  }

  let raw: RawTicker[];
  try {
    raw = await input.fetchTickers();
    runtime.lastTickerAt = new Date(input.now).toISOString();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Delta tickers failed.";
    const unverified = book.positions.map((position) =>
      position.state === "CLOSED"
        ? position
        : { ...position, state: "UNVERIFIED" as const },
    );
    runtime.recoveryOk = true;
    runtime.entriesBlocked = true;
    runtime.cycleStatus = "ticker_failed";
    runtime.detail = message;
    runtime.lastManagementAt = new Date(input.now).toISOString();
    const nextBook: Book = { ...book, positions: unverified };
    const view = failedView(input.config, input.now, runtime, message, nextBook);
    await input.save(nextBook, view, runtime);
    return view;
  }

  const openSymbols = new Set(
    book.positions.filter((p) => p.state !== "CLOSED").map((p) => p.symbol),
  );
  const managementQuotes = buildManagementQuotes(raw, openSymbols, input.now, input.config.maxDataAgeMs);

  let specs = new Map<string, ContractSpec>();
  let specError: string | null = null;
  if (input.allowDiscovery) {
    try {
      specs = await input.fetchSpecs();
    } catch (error) {
      specError = error instanceof Error ? error.message : "Product specs failed.";
    }
  }
  const { eligible, excluded } = selectUniverse(raw, input.now, input.config, specs);
  const dataAgeMs = oldestQuoteAge(eligible, input.now);
  const thin = eligible.length < 8;
  const blockEntries = !input.allowDiscovery || thin || specError != null;
  const blockReason = !input.allowDiscovery
    ? "Startup management pass. Discovery has not been enabled yet."
    : specError
      ? `Product specs unavailable. New entries blocked. ${specError}`
      : thin
        ? `Only ${eligible.length} perpetuals passed filters. New shorts stay off. Open stops still run.`
        : null;

  let candleAt: number | null = null;
  const result = await orchestrate({
    quotes: eligible,
    managementQuotes,
    book,
    config: input.config,
    now: input.now,
    allowDiscovery: input.allowDiscovery && specError == null,
    blockEntries,
    blockReason: blockReason ?? undefined,
    loadCandles: async (symbol, resolution) => {
      const candles = await input.loadCandles(symbol, resolution);
      candleAt = input.now;
      return candles;
    },
    discoveryRunner: input.discoveryRunner,
    paperFill: input.paperFill,
    onManaged: async (managed) => {
      runtime.recoveryOk = true;
      runtime.lastManagementAt = new Date(input.now).toISOString();
      runtime.entriesBlocked = true;
      runtime.cycleStatus = "managed";
      const view = buildView({
        result: {
          book: managed,
          sentiment: null,
          rotation: null,
          scanner: null,
          selection: null,
          technical: null,
          proposal: null,
          risk: null,
          events: [],
          disagreements: [],
          traces: [],
          warnings: [],
          error: null,
          openedId: null,
          entriesBlocked: true,
          discoveryRan: false,
        },
        config: input.config,
        universe: eligible.length,
        excluded,
        now: input.now,
        dataAgeMs,
        runtime,
      });
      await input.save(managed, view, runtime);
    },
  });

  if (candleAt != null) runtime.lastCandleAt = new Date(candleAt).toISOString();
  if (result.discoveryRan) runtime.lastDiscoveryAt = new Date(input.now).toISOString();
  runtime.lastManagementAt = runtime.lastManagementAt ?? new Date(input.now).toISOString();
  runtime.entriesBlocked = result.entriesBlocked || result.book.account.halted;
  runtime.cycleStatus = result.error ? "discovery_failed" : result.entriesBlocked ? "entries_blocked" : "ok";
  runtime.detail = result.error ?? blockReason;
  const openUnverified = result.book.positions.filter((p) => p.state === "UNVERIFIED").length;
  if (openUnverified > 0 && !runtime.detail) {
    runtime.detail = `${openUnverified} open short(s) have no fresh quote.`;
  }
  const view = buildView({
    result,
    config: input.config,
    universe: eligible.length,
    excluded,
    now: input.now,
    dataAgeMs,
    runtime,
  });
  await input.save(result.book, view, runtime);
  return view;
}

function failedView(
  config: DeskConfig,
  now: number,
  runtime: RuntimeSnapshot,
  message: string,
  book: Book | null,
): DeskView {
  const base = coldView(config, runtime);
  if (!book) {
    return {
      ...base,
      generatedAt: new Date(now).toISOString(),
      error: message,
      health: { ...base.health, ok: false, halt: false, haltReason: null, warnings: [message], worker: runtime, entriesBlocked: true, blockReason: message },
    };
  }
  return buildView({
    result: {
      book,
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
      events: [],
      disagreements: [],
      traces: [],
      warnings: [message],
      error: message,
      openedId: null,
      entriesBlocked: true,
      discoveryRan: false,
    },
    config,
    universe: 0,
    excluded: [],
    now,
    dataAgeMs: null,
    runtime,
  });
}

export function blankBook(equity: number): Book {
  return { account: freshAccount(equity), positions: [], queue: [], profiles: [] };
}
