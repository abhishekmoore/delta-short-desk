import { hostname } from "node:os";
import { redactSensitiveText } from "../auth/admin-policy.ts";
import { runDesk, runManagementPass } from "./cycle.server.ts";
import { claimWorkerLease, releaseWorkerLease } from "./store.ts";
import { resolveConfig } from "./types.ts";
import { createDeskWorker } from "./worker.ts";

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
  const config = resolveConfig(process.env);
  const owner = `${hostname()}-${process.pid}`;
  const worker = createDeskWorker({
    intervalMs: config.cycleIntervalMs,
    run: async (phase) => {
      const ttl = Math.max(config.cycleIntervalMs * 3, 90_000);
      const claimed = await claimWorkerLease(owner, ttl).catch((error: unknown) => {
        console.error(
          "[shortline] lease failed",
          redactSensitiveText(error instanceof Error ? error.message : "failed"),
        );
        return false;
      });
      if (!claimed) {
        console.warn("[shortline] another process holds the worker lease. This cycle was skipped.");
        return;
      }
      if (phase === "manage") await runManagementPass();
      else await runDesk();
    },
  });
  globalRef.__shortlineWorker = worker;
  const stop = () => {
    worker.stop();
    void releaseWorkerLease(owner).catch(() => undefined);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  void worker.start().catch((error: unknown) => {
    console.error(
      "[shortline] worker failed",
      redactSensitiveText(error instanceof Error ? error.message : "failed"),
    );
  });
}
