import { createServerFn } from "@tanstack/react-start";

async function protectDesk(): Promise<void> {
  const { requireDeskOperator } = await import("../auth/admin-guard.server.ts");
  await requireDeskOperator();
}

export const readDeskState = createServerFn({ method: "GET" }).handler(async () => {
  await protectDesk();
  const { readDesk } = await import("./cycle.server.ts");
  return readDesk();
});

export const runDeskCycle = createServerFn({ method: "POST" }).handler(async () => {
  await protectDesk();
  const { runDesk } = await import("./cycle.server.ts");
  return runDesk();
});

export const armLiveTrial = createServerFn({ method: "POST" })
  .validator((data: { confirm?: string }) => data)
  .handler(async ({ data }) => {
    await protectDesk();
    const { armLiveTrial: arm } = await import("./live/control.ts");
    return arm(data.confirm ?? "");
  });

export const killLiveTrial = createServerFn({ method: "POST" })
  .validator((data: { confirm?: string }) => data)
  .handler(async ({ data }) => {
    await protectDesk();
    const { killLiveTrial: kill } = await import("./live/control.ts");
    return kill(data.confirm ?? "");
  });

export const readLivePanel = createServerFn({ method: "GET" }).handler(async () => {
  await protectDesk();
  const { livePanel } = await import("./live/control.ts");
  return livePanel();
});

export const returnToPaper = createServerFn({ method: "POST" })
  .validator((data: { confirm?: string }) => data)
  .handler(async ({ data }) => {
    await protectDesk();
    const { returnToPaper: release } = await import("./live/control.ts");
    return release(data.confirm ?? "");
  });

export const readLiveAccount = createServerFn({ method: "GET" }).handler(async () => {
  await protectDesk();
  const { readOnlyAccount } = await import("./live/probe.ts");
  return readOnlyAccount();
});

export const clearDeskHalt = createServerFn({ method: "POST" }).handler(async () => {
  await protectDesk();
  const { acknowledgeHalt } = await import("./cycle.server.ts");
  return acknowledgeHalt();
});

export const readDeskGate = createServerFn({ method: "GET" }).handler(async () => {
  const { currentDeskGate } = await import("../auth/admin-guard.server.ts");
  return currentDeskGate();
});
