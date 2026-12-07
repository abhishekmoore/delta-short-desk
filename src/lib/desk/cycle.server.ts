import { executeDeskCycle } from "./cycle.ts";
import { fetchCandles, fetchProducts, fetchTickers } from "./delta.ts";
import { emptyRuntime, assessHealth, isOperationalReason } from "./health.ts";
import { freshAccount } from "./paper.ts";
import { indexSpecs } from "./specs.ts";
import { clearHaltFlag, loadBook, loadRuntime, loadSnapshot, saveCycle } from "./store.ts";
import { resolveConfig, type DeskView, type RuntimeSnapshot } from "./types.ts";
import { coldView } from "./view.ts";

let chain: Promise<unknown> = Promise.resolve();
let specCache: { at: number; rows: Record<string, unknown>[] } | null = null;

function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function readDesk(): Promise<DeskView> {
  return readSnapshot();
}

export function runDesk(): Promise<DeskView> {
  return locked(() => execute(true));
}

export function runManagementPass(): Promise<DeskView> {
  return locked(() => execute(false));
}

export function acknowledgeHalt(): Promise<DeskView> {
  return locked(async () => {
    await clearHaltFlag();
    return execute(true);
  });
}

async function readSnapshot(): Promise<DeskView> {
  const config = resolveConfig(process.env);
  const runtime = await loadRuntime().catch(() => emptyRuntime());
  const cached = await loadSnapshot().catch(() => null);
  if (cached) {
    const check = assessHealth({
      runtime,
      now: Date.now(),
      intervalMs: config.cycleIntervalMs,
      openUnverified: cached.positions.filter((position) => position.state === "UNVERIFIED").length,
      persistenceOk: true,
    });
    return {
      ...cached,
      health: {
        ...cached.health,
        ok: check.ok && !cached.health.halt,
        warnings: [...cached.health.warnings.filter((warning) => !isOperationalReason(warning)), ...check.reasons],
        worker: runtime,
        entriesBlocked: runtime.entriesBlocked || cached.health.entriesBlocked,
      },
    };
  }
  return coldView(config, runtime);
}

async function execute(allowDiscovery: boolean): Promise<DeskView> {
  const config = resolveConfig(process.env);
  const runtime = await loadRuntime().catch(() => emptyRuntime());
  return executeDeskCycle({
    config,
    now: Date.now(),
    allowDiscovery,
    runtime,
    loadBook: () => loadBook(config.startingEquity),
    save: (book, view, next) => saveCycle(book, view, next),
    fetchTickers: () => fetchTickers(config.apiBase),
    fetchSpecs: async () => {
      const now = Date.now();
      if (specCache && now - specCache.at < 10 * 60_000) return indexSpecs(specCache.rows, config.maxLeverage);
      const rows = await fetchProducts(config.apiBase);
      specCache = { at: now, rows };
      return indexSpecs(rows, config.maxLeverage);
    },
    loadCandles: (symbol, resolution) => fetchCandles(config.apiBase, symbol, resolution, Date.now()),
  });
}

export async function currentRuntime(): Promise<RuntimeSnapshot> {
  return loadRuntime().catch(() => emptyRuntime());
}

export function emptyBook(equity: number) {
  return {
    account: freshAccount(equity),
    positions: [],
    queue: [],
    profiles: [],
  };
}
