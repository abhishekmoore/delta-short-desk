import { executeDeskCycle } from "./cycle.ts";
import { fetchCandles, fetchProducts, fetchTickers } from "./delta.ts";
import { emptyRuntime, assessHealth, isOperationalReason } from "./health.ts";
import { assessTrial, type TrialRow } from "./live/gate.ts";
import { maybeRunLive } from "./live/pass.ts";
import { auditLive, loadTrial } from "./live/persist.ts";
import { liveFollowUp, missingEpochBlocksLiveExchange, RELEASE_TOKEN_UNSAVED, releaseLeftTokenBehind } from "./live/safety.ts";
import { freshAccount } from "./paper.ts";
import { indexSpecs } from "./specs.ts";
import { clearHaltFlag, loadBook, loadRuntime, loadSnapshot, saveCycle } from "./store.ts";
import { resolveConfig, type DeskView, type RuntimeSnapshot } from "./types.ts";
import { coldView } from "./view.ts";
import { beginLiveExecution, endLiveExecution, withLiveLock } from "./live/lock.ts";
import { consumeReadOnlyCycle, currentLeaseEpoch, renewAdminLease, setDeskMonitor } from "./live/authority.ts";
import { createDeltaExchange } from "./live/http.ts";
import { runOutageManagement } from "./live/outage.ts";
import { applyTrial } from "./live/token.ts";
import { managementAuthorityRevoked, managementLockHeld, readManagementToken, stateDirFromEnv, writeManagementToken } from "./live/token-store.ts";
import { INDIA_API_ORIGIN } from "./live/product.ts";
import { overlaySocketMarks, setIndiaMarketSymbols, socketTickerFallback } from "./market/feed.ts";

let specCache: { at: number; rows: Record<string, unknown>[] } | null = null;

function locked<T>(fn: () => Promise<T>): Promise<T> {
  return withLiveLock(fn);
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
  let persistenceOk = true;
  const runtime = await loadRuntime().catch(() => {
    persistenceOk = false;
    return emptyRuntime();
  });
  const cached = await loadSnapshot().catch(() => {
    persistenceOk = false;
    return null;
  });
  if (cached) {
    const check = assessHealth({
      runtime,
      now: Date.now(),
      intervalMs: config.cycleIntervalMs,
      openUnverified: cached.positions.filter((position) => position.state === "UNVERIFIED").length,
      persistenceOk,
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
  return coldView(config, runtime, persistenceOk);
}

async function execute(allowDiscovery: boolean): Promise<DeskView> {
  const config = resolveConfig(process.env);
  const runtime = await loadRuntime().catch(() => emptyRuntime());
  const now = Date.now();
  let trial: TrialRow | null = null;
  let trialLoaded = true;
  try {
    trial = await loadTrial();
  } catch {
    trialLoaded = false;
    await auditLive("live-error", {
      message: "Database unavailable. No new entry. Exchange management retries when the trial row can be read.",
    }).catch(() => undefined);
  }
  const gate = assessTrial({
    unlock: process.env.DESK_LIVE_UNLOCK,
    trial,
    now,
    killed: trial?.killedAt != null,
  });
  let view: DeskView;
  let signalFailed = false;
  try {
    view = await executeDeskCycle({
      config,
      now,
      allowDiscovery,
      runtime,
    paperFill: trialLoaded && gate.paperFill,
      loadBook: () => loadBook(config.startingEquity),
      save: (book, nextView, next) => saveCycle(book, nextView, next),
      fetchTickers: async () => {
        const nowMs = Date.now();
        try {
          const rows = await fetchTickers(config.apiBase);
          setIndiaMarketSymbols(
            rows
              .filter((row) => String(row.contract_type ?? "") === "perpetual_futures")
              .map((row) => String(row.symbol ?? "")),
          );
          return overlaySocketMarks(rows, nowMs);
        } catch (error) {
          const fallback = socketTickerFallback(nowMs);
          if (fallback.length > 0) return fallback;
          throw error;
        }
      },
      fetchSpecs: async () => {
        const stamped = Date.now();
        if (specCache && stamped - specCache.at < 10 * 60_000) return indexSpecs(specCache.rows, config.maxLeverage);
        const rows = await fetchProducts(config.apiBase);
        specCache = { at: stamped, rows };
        return indexSpecs(rows, config.maxLeverage);
      },
      loadCandles: (symbol, resolution) => fetchCandles(config.apiBase, symbol, resolution, Date.now()),
    });
  } catch {
    signalFailed = true;
    await auditLive("live-error", {
      message: "Signal pipeline failed. No new entry. Exchange positions are still reconciled.",
    }).catch(() => undefined);
    view = await readSnapshot().catch(() => coldView(config, runtime));
  }
  const follow = liveFollowUp({
    signalFailed,
    trialLoaded,
    manageExchange: gate.manageExchange,
  });
  const readOnly = consumeReadOnlyCycle();
  const dir = stateDirFromEnv();
  if (trial && trialLoaded && dir && managementLockHeld()) {
    const current = await readManagementToken(dir);
    if (releaseLeftTokenBehind(trial, current)) {
      setDeskMonitor({
        manual: true,
        observeOnly: true,
        databaseUnavailable: false,
        phrase: RELEASE_TOKEN_UNSAVED,
      });
    }
    await writeManagementToken(
      dir,
      applyTrial(current, trial, now, process.env.SHORTLINE_LEASE_OWNER ?? null, currentLeaseEpoch() ?? 0),
    );
  }
  if (
    missingEpochBlocksLiveExchange({
      trialLoaded,
      runExchange: follow.runExchange,
      leaseEpoch: currentLeaseEpoch(),
    }) ||
    (trialLoaded && currentLeaseEpoch() != null && !(await renewAdminLease()))
  ) {
    setDeskMonitor({
      databaseUnavailable: false,
      observeOnly: true,
      authorityRevoked: false,
      auditUnsaved: false,
      phrase: "LEASE LOST. No order was sent.",
      manual: true,
    });
    return view;
  }
  const inflight = dir && managementLockHeld() ? (await readManagementToken(dir))?.inflight != null : false;
  if (!trialLoaded || readOnly || inflight) {
    const apiKey = process.env.DELTA_API_KEY?.trim() ?? "";
    const apiSecret = process.env.DELTA_API_SECRET?.trim() ?? "";
    const exchange = apiKey && apiSecret ? createDeltaExchange({ apiBase: INDIA_API_ORIGIN, apiKey, apiSecret }) : null;
    const outage = await runOutageManagement({ now, exchange, readOnly, databaseAvailable: trialLoaded });
    setDeskMonitor({
      databaseUnavailable: !trialLoaded,
      observeOnly: outage.observeOnly,
      authorityRevoked: managementAuthorityRevoked() || (outage.phrase?.startsWith("LOCK INTEGRITY FAILED") ?? false),
      auditUnsaved: false,
      phrase: !trialLoaded && !outage.phrase ? "DATABASE UNAVAILABLE. New entries are disabled." : outage.phrase,
      manual: outage.manual || !trialLoaded,
    });
  } else if (follow.runExchange && trial) {
    setDeskMonitor({ databaseUnavailable: false, observeOnly: false, phrase: null, manual: false });
    beginLiveExecution();
    try {
      await maybeRunLive({ view, trial, now, blockNewEntries: follow.blockNewEntries });
    } catch (error) {
      await auditLive("live-error", {
        message: error instanceof Error ? error.message : "Live pass failed. No further order was sent by this cycle.",
      }).catch(() => {
        setDeskMonitor({ auditUnsaved: true, manual: true, phrase: "AUDIT UNSAVED. The exchange call was not repeated." });
      });
    } finally {
      endLiveExecution();
    }
  }
  return view;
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
