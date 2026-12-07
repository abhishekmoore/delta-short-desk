export type DeskPhase = "manage" | "full";

/**
 * Process-local scheduler. The first call is management only. Discovery is
 * enabled only after that pass resolves. Overlapping ticks share one chain.
 * This does not coordinate multiple OS processes; the caller holds a DB lease.
 */
export function createDeskWorker(options: {
  run: (phase: DeskPhase) => Promise<void>;
  intervalMs: number;
  schedule?: (cb: () => void, ms: number) => { cancel: () => void };
}) {
  let timer: { cancel: () => void } | null = null;
  let chain: Promise<void> = Promise.resolve();
  let stopped = false;
  const schedule =
    options.schedule ??
    ((cb, ms) => {
      const id = setInterval(cb, ms);
      return { cancel: () => clearInterval(id) };
    });

  function enqueue(phase: DeskPhase): Promise<void> {
    chain = chain.then(
      () => (stopped ? undefined : options.run(phase)),
      () => (stopped ? undefined : options.run(phase)),
    );
    return chain;
  }

  return {
    start(): Promise<void> {
      return (async () => {
        await enqueue("manage");
        if (stopped) return;
        await enqueue("full");
        if (stopped) return;
        timer = schedule(() => {
          void enqueue("full");
        }, options.intervalMs);
      })();
    },
    stop(): void {
      stopped = true;
      timer?.cancel();
      timer = null;
    },
  };
}
