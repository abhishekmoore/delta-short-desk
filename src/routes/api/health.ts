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
        const { readAdminMode, toPublicHealth } = await import("@/lib/auth/admin-policy");
        const config = resolveConfig(process.env);
        const admin = readAdminMode(process.env);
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
          const reasons = [...check.reasons];
          if (admin.state === "misconfigured") reasons.push("Private admin authentication is misconfigured.");
          const body = toPublicHealth({
            ok: check.ok && admin.state !== "misconfigured",
            stale: check.stale,
            entriesBlocked: runtime.entriesBlocked,
            liveMode: gate.mode,
            liveEntries: gate.entriesAllowed,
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
              liveMode: "PAPER",
              liveEntries: false,
              reasons: [message],
            }),
            { status: 503, headers: { "cache-control": "no-store" } },
          );
        }
      },
    },
  },
});