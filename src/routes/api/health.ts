import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/health")({
  server: {
    handlers: {
      GET: async () =>
        Response.json({
          ok: true,
          paper: true,
          liveTradingEnabled: false,
          service: "shortline",
        }),
    },
  },
});
