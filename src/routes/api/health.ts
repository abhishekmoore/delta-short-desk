import { createFileRoute } from "@tanstack/react-router";
import { assessHealth } from "@/lib/desk/health";
import { assessTrial, trialPhase } from "@/lib/desk/live/gate";
import { readLossGuard } from "@/lib/desk/live/guard-status";
import { loadTrial } from "@/lib/desk/live/persist";
import { observePublishedMarket } from "@/lib/desk/market/publish";
import { loadBook, loadMarketPublication, loadRuntime } from "@/lib/desk/store";
import { resolveConfig } from "@/lib/desk/types";

export const Route = createFileRoute("/api/health")({
  server: {
    handlers: {
      GET: async () => {
        const { readAdminMode, toPublicHealth } = await import("@/lib/auth/admin-policy");
        const config = resolveConfig(process.env);
        const admin = readAdminMode(process.env);
        const now = Date.now();
        const commit = process.env.SHORTLINE_COMMIT ?? null;
        try {
          const runtime = await loadRuntime();
          const book = await loadBook(config.startingEquity);
          const published = await loadMarketPublication();
          const market = observePublishedMarket(published, now);
          const openUnverified = book.positions.filter((position) => position.state === "UNVERIFIED").length;
          const check = assessHealth({
            runtime,
            now,
            intervalMs: config.cycleIntervalMs,
            openUnverified,
            persistenceOk: true,
          });
          const trial = await loadTrial().catch(() => null);
          const gate = assessTrial({
            unlock: process.env.DESK_LIVE_UNLOCK,
            trial,
            now,
            killed: trial?.killedAt != null,
          });
          const reasons = [...check.reasons, ...gate.reasons];
          if (admin.state === "misconfigured") reasons.push("Private admin authentication is misconfigured.");
          const lossGuard = gate.manageExchange ? readLossGuard() : "unknown";
          const body = toPublicHealth({
            ok: check.ok && admin.state !== "misconfigured",
            stale: check.stale,
            entriesBlocked: runtime.entriesBlocked,
            runtimeEntriesBlocked: runtime.entriesBlocked,
            liveMode: gate.mode,
            liveEntries: gate.entriesAllowed,
            execution: gate.manageExchange ? "live-trial" : "paper",
            marketData: market.state,
            marketTickAt: market.tickAt,
            marketError: market.error,
            marketFresh: market.fresh,
            lossGuard,
            kill: trial?.killedAt != null,
            trial: trialPhase(trial, now),
            liveTradingEnabled: config.liveTradingEnabled,
            commit,
            reasons,
          });
          const status = check.ok && admin.state !== "misconfigured" ? 200 : 503;
          return Response.json(body, { status, headers: { "cache-control": "no-store" } });
        } catch (error) {
          const message = error instanceof Error ? error.message : "Health check failed.";
          return Response.json(
            toPublicHealth({
              ok: false,
              stale: true,
              entriesBlocked: true,
              runtimeEntriesBlocked: true,
              liveMode: "PAPER",
              liveEntries: false,
              execution: "paper",
              marketData: "down",
              marketFresh: false,
              lossGuard: "unknown",
              kill: false,
              trial: "none",
              liveTradingEnabled: config.liveTradingEnabled,
              commit,
              reasons: [message],
            }),
            { status: 503, headers: { "cache-control": "no-store" } },
          );
        }
      },
    },
  },
});
