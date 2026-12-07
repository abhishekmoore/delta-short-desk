import { createFileRoute } from "@tanstack/react-router";
import { assessHealth } from "@/lib/desk/health";
import { assessTrial } from "@/lib/desk/live/gate";
import { loadTrial } from "@/lib/desk/live/persist";
import { loadBook, loadRuntime } from "@/lib/desk/store";
import { resolveConfig } from "@/lib/desk/types";

export const Route = createFileRoute("/api/health")({
  server: {
    handlers: {
      GET: async () => {
        const config = resolveConfig(process.env);
        try {
          const runtime = await loadRuntime();
          const book = await loadBook(config.startingEquity);
          const openUnverified = book.positions.filter((position) => position.state === "UNVERIFIED").length;
          const check = assessHealth({
            runtime,
            now: Date.now(),
            intervalMs: config.cycleIntervalMs,
            openUnverified,
            persistenceOk: true,
          });
          const trial = await loadTrial().catch(() => null);
          const gate = assessTrial({
            unlock: process.env.DESK_LIVE_UNLOCK,
            trial,
            now: Date.now(),
            killed: trial?.killedAt != null,
          });
          return Response.json(
            {
              ok: check.ok,
              paper: true,
              liveTradingEnabled: false,
              liveMode: gate.mode,
              liveEntries: gate.entriesAllowed,
              service: "shortline",
              stale: check.stale,
              entriesBlocked: runtime.entriesBlocked,
              reasons: check.reasons,
              worker: runtime,
            },
            { status: check.ok ? 200 : 503 },
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : "Health check failed.";
          return Response.json(
            {
              ok: false,
              paper: true,
              liveTradingEnabled: false,
              liveMode: "PAPER",
              liveEntries: false,
              service: "shortline",
              stale: true,
              entriesBlocked: true,
              reasons: [message],
            },
            { status: 503 },
          );
        }
      },
    },
  },
});