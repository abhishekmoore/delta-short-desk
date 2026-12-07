import { fetchCandles, fetchTickers } from "./delta.ts";
import { freshAccount } from "./paper.ts";
import { orchestrate, type Book } from "./orchestrate.ts";
import { clearHaltFlag, loadBook, loadSnapshot, saveCycle } from "./store.ts";
import { resolveConfig } from "./types.ts";
import { selectUniverse } from "./universe.ts";
import { buildView, coldView } from "./view.ts";
import type { DeskView } from "./types.ts";

let chain: Promise<unknown> = Promise.resolve();

function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function readDesk(): Promise<DeskView> {
  return locked(() => readOrRun(false));
}

export function runDesk(): Promise<DeskView> {
  return locked(() => readOrRun(true));
}

export function acknowledgeHalt(): Promise<DeskView> {
  return locked(async () => {
    await clearHaltFlag();
    return readOrRun(true);
  });
}

async function readOrRun(force: boolean): Promise<DeskView> {
  const config = resolveConfig(process.env);
  if (!force) {
    const cached = await loadSnapshot().catch(() => null);
    if (cached) return cached;
  }
  try {
    const raw = await fetchTickers(config.apiBase);
    const now = Date.now();
    const { eligible, excluded } = selectUniverse(raw, now, config);
    const ages = eligible.map((q) => Math.max(0, now - q.timestampMs));
    const dataAgeMs = ages.length ? Math.min(...ages) : null;
    if (eligible.length < 8) {
      const book = await loadBook(config.startingEquity).catch(
        () =>
          ({
            account: freshAccount(config.startingEquity),
            positions: [],
            queue: [],
            profiles: [],
          }) satisfies Book,
      );
      const view = buildView({
        result: {
          book,
          sentiment: null,
          rotation: null,
          scanner: null,
          selection: null,
          technical: null,
          proposal: null,
          risk: {
            outcome: "HALT_TRADING",
            reasons: [`Only ${eligible.length} perpetuals passed filters. New shorts are halted.`],
            approvedQty: null,
            approvedLeverage: null,
            approvedMargin: null,
            approvedPlannedLoss: null,
            queue: false,
          },
          events: [],
          disagreements: [],
          traces: [],
          warnings: [`Excluded ${excluded.length} contracts.`],
          error: "Universe too thin to trade.",
          openedId: null,
        },
        config,
        universe: eligible.length,
        excluded,
        now,
        dataAgeMs,
      });
      await saveCycle(book, view);
      return view;
    }
    const book = await loadBook(config.startingEquity);
    const result = await orchestrate({
      quotes: eligible,
      book,
      config,
      now,
      loadCandles: (symbol, resolution) => fetchCandles(config.apiBase, symbol, resolution, now),
    });
    const view = buildView({
      result,
      config,
      universe: eligible.length,
      excluded,
      now,
      dataAgeMs,
    });
    await saveCycle(result.book, view);
    return view;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Delta cycle failed.";
    const previous = await loadSnapshot().catch(() => null);
    if (previous) {
      return {
        ...previous,
        error: message,
        health: {
          ...previous.health,
          ok: false,
          halt: true,
          haltReason: message,
          warnings: [`Market data unreliable. Existing book kept. ${message}`, ...previous.health.warnings],
        },
      };
    }
    const blank = coldView(config);
    return {
      ...blank,
      error: message,
      health: { ...blank.health, ok: false, halt: true, haltReason: message, warnings: [message] },
    };
  }
}
