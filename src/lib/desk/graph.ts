import type { GraphTrace } from "./types.ts";

/**
 * Small typed graph. Nodes share one state object, record timing, and fail
 * closed on timeout. This is the orchestration layer — not seven chat models.
 */
export class DeskGraph<S> {
  readonly traces: GraphTrace[] = [];
  private state: S;
  private workflow: GraphTrace["workflow"];

  constructor(state: S, workflow: GraphTrace["workflow"]) {
    this.state = state;
    this.workflow = workflow;
  }

  snapshot(): S {
    return this.state;
  }

  async step<T>(name: string, timeoutMs: number, fn: (state: S) => Promise<T> | T): Promise<T> {
    const started = Date.now();
    try {
      const result = await withTimeout(Promise.resolve().then(() => fn(this.state)), timeoutMs, name);
      this.traces.push({ workflow: this.workflow, node: name, ok: true, ms: Date.now() - started });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : "node failed";
      this.traces.push({
        workflow: this.workflow,
        node: name,
        ok: false,
        ms: Date.now() - started,
        error: message,
      });
      throw error;
    }
  }

  async parallel<T extends Record<string, unknown>>(
    name: string,
    timeoutMs: number,
    jobs: { [K in keyof T]: (state: S) => Promise<T[K]> | T[K] },
  ): Promise<T> {
    const started = Date.now();
    try {
      const entries = Object.entries(jobs) as [keyof T, (state: S) => Promise<T[keyof T]> | T[keyof T]][];
      const values = await withTimeout(
        Promise.all(entries.map(async ([key, job]) => [key, await job(this.state)] as const)),
        timeoutMs,
        name,
      );
      this.traces.push({ workflow: this.workflow, node: name, ok: true, ms: Date.now() - started });
      return Object.fromEntries(values) as T;
    } catch (error) {
      const message = error instanceof Error ? error.message : "parallel node failed";
      this.traces.push({
        workflow: this.workflow,
        node: name,
        ok: false,
        ms: Date.now() - started,
        error: message,
      });
      throw error;
    }
  }
}

export function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function withRetry<T>(fn: () => Promise<T>, tries: number, label: string): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i += 1) {
    try {
      return await fn();
    } catch (error) {
      last = error;
    }
  }
  const message = last instanceof Error ? last.message : "failed";
  throw new Error(`${label} failed after ${tries} tries: ${message}`);
}
