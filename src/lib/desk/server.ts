import { createServerFn } from "@tanstack/react-start";

export const readDeskState = createServerFn({ method: "GET" }).handler(async () => {
  const { readDesk } = await import("./cycle.server.ts");
  return readDesk();
});

export const runDeskCycle = createServerFn({ method: "POST" }).handler(async () => {
  const { runDesk } = await import("./cycle.server.ts");
  return runDesk();
});

export const clearDeskHalt = createServerFn({ method: "POST" }).handler(async () => {
  const { acknowledgeHalt } = await import("./cycle.server.ts");
  return acknowledgeHalt();
});
