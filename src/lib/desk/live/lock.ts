let chain: Promise<unknown> = Promise.resolve();
let executions = 0;

/** One queue for worker cycles, ARM LIVE TRIAL, KILL LIVE, and RETURN TO PAPER. */
export function withLiveLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function beginLiveExecution(): void {
  executions += 1;
}

export function endLiveExecution(): void {
  executions = Math.max(0, executions - 1);
}

export function liveExecutionInFlight(): boolean {
  return executions > 0;
}

export function whenLiveLockIdle(): Promise<void> {
  return chain.then(
    () => undefined,
    () => undefined,
  );
}

