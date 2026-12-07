import { definePlugin } from "nitro";

export default definePlugin(() => {
  void import("../../src/lib/desk/worker.server.ts")
    .then((mod) => mod.startDeskWorker())
    .catch((error) => {
      console.error("[shortline] worker plugin failed", error);
    });
});
