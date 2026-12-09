import { hostname } from "node:os";
import { redactSensitiveText } from "../auth/admin-policy.ts";
import { runDesk, runManagementPass } from "./cycle.server.ts";
import { claimWorkerLease, releaseWorkerLease } from "./store.ts";
import { resolveConfig } from "./types.ts";
import { createDeskWorker } from "./worker.ts";
import { noteLeaseEpoch, noteReadOnlyCycle } from "./live/authority.ts";
import { acquireManagementAuthority, releaseManagementAuthority, stateDirFromEnv } from "./live/token-store.ts";
import { whenLiveLockIdle } from "./live/lock.ts";
import { startIndiaMarketFeed, stopIndiaMarketFeed } from "./market/feed.ts";
import { createMarketPublisher, MARKET_PUBLISH_INTERVAL_MS } from "./market/publish.ts";
import { writeMarketPublication } from "./store.ts";

const globalRef = globalThis as typeof globalThis & {
  __shortlineWorker?: { stop: () => void };
};

/**
 * Starts the process-local paper worker. Safe to call more than once.
 * A second OS process must take the database lease; this guard only covers
 * the current process (including Vite HMR reloads).
 */
export function startDeskWorker(): void {
  void import("../auth/admin-bootstrap.server.ts")
    .then((mod) => mod.ensureSingleAdmin())
    .catch((error: unknown) => {
      console.error(
        "[shortline] admin setup failed",
        redactSensitiveText(error instanceof Error ? error.message : "failed"),
      );
    });
  if (globalRef.__shortlineWorker) return;
  const feed = startIndiaMarketFeed();
  let lastPublishLog = 0;
  const publisher = createMarketPublisher({
    read: () => {
      const status = feed.status();
      return { state: status.state, lastTickAt: status.lastTickAt, lastError: status.lastError };
    },
    write: (row) => writeMarketPublication(row),
  });
  const publishOnce = () => {
    void publisher.tick().catch((error: unknown) => {
      const at = Date.now();
      if (at - lastPublishLog < 30_000) return;
      lastPublishLog = at;
      console.error(
        "[shortline] market status was not published",
        redactSensitiveText(error instanceof Error ? error.message : "failed"),
      );
    });
  };
  feed.setStatusListener(publishOnce);
  const publishTimer = setInterval(publishOnce, MARKET_PUBLISH_INTERVAL_MS);
  publishOnce();
  const config = resolveConfig(process.env);
  const owner = `${hostname()}-${process.pid}`;
  process.env.SHORTLINE_LEASE_OWNER = owner;
  const stateDir = stateDirFromEnv();
  const worker = createDeskWorker({
    intervalMs: config.cycleIntervalMs,
    run: async (phase) => {
      const ttl = Math.max(config.cycleIntervalMs * 3, 90_000);
      const claimed = await claimWorkerLease(owner, ttl).then(
        (result) => result,
        (error: unknown) => {
          console.error(
            "[shortline] lease failed",
            redactSensitiveText(error instanceof Error ? error.message : "failed"),
          );
          return null;
        },
      );
      if (claimed == null) {
        noteLeaseEpoch(null);
        if (phase === "manage") await runManagementPass();
        else await runDesk();
        return;
      }
      if (!claimed.granted) {
        console.warn("[shortline] another process holds the worker lease. This cycle was skipped.");
        return;
      }
      noteLeaseEpoch(claimed.epoch);
      if (phase === "manage") await runManagementPass();
      else await runDesk();
    },
  });
  globalRef.__shortlineWorker = worker;
  const stop = () => {
    clearInterval(publishTimer);
    feed.setStatusListener(null);
    try {
      stopIndiaMarketFeed();
    } finally {
      worker.stop();
      void whenLiveLockIdle().finally(async () => {
        await releaseManagementAuthority();
        await releaseWorkerLease(owner).catch(() => undefined);
      });
    }
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  void (async () => {
    if (stateDir) {
      const acquired = await acquireManagementAuthority(stateDir);
      if (!acquired.ok) {
        console.error("[shortline] management lock was not acquired", redactSensitiveText(acquired.reason));
      } else {
        noteReadOnlyCycle();
      }
    }
    await worker.start();
  })().catch((error: unknown) => {
    console.error(
      "[shortline] worker failed",
      redactSensitiveText(error instanceof Error ? error.message : "failed"),
    );
  });
}
