import type { LlmClient, WorkerRunner } from "../pipeline/types.ts";

export interface Clock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}
export const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

export interface TokenBucket {
  /** Resolves when one request may start. Callers are served strictly in arrival order. */
  acquire(): Promise<void>;
  /** Total requests released so far. */
  readonly granted: number;
}

/**
 * Global token bucket: `perMinute` sustained requests, bursts up to `burst`. Shared by every call to one provider so that
 * concurrency can never exceed the provider's limit. The clock is injectable (fake clock in tests).
 */
export function createTokenBucket(opts: { perMinute: number; burst?: number; clock?: Clock }): TokenBucket {
  if (!(opts.perMinute > 0)) throw new Error("perMinute must be > 0");
  const clock = opts.clock ?? realClock;
  const capacity = Math.max(1, opts.burst ?? 1);
  const perMs = opts.perMinute / 60_000;
  let tokens = capacity;
  let last = clock.now();
  let granted = 0;
  let chain: Promise<void> = Promise.resolve();

  const refill = () => {
    const t = clock.now();
    tokens = Math.min(capacity, tokens + (t - last) * perMs);
    last = t;
  };
  const take = async () => {
    for (;;) {
      refill();
      if (tokens >= 1) {
        tokens -= 1;
        granted++;
        return;
      }
      await clock.sleep(Math.max(1, Math.ceil((1 - tokens) / perMs)));
    }
  };
  return {
    acquire() {
      const mine = chain.then(take);
      chain = mine.catch(() => undefined);
      return mine;
    },
    get granted() {
      return granted;
    },
  };
}

export interface CallCounters {
  llmCalls: number;
  llmRateLimited: number;
  workerCalls: number;
  workerRateLimited: number;
}
export const newCounters = (): CallCounters => ({ llmCalls: 0, llmRateLimited: 0, workerCalls: 0, workerRateLimited: 0 });

/** Wrap an LlmClient: every call waits for the bucket; 429s are counted (not retried here). */
export function limitedLlm(inner: LlmClient, bucket: TokenBucket, counters: CallCounters = newCounters()): LlmClient {
  return {
    async completeJson(o) {
      await bucket.acquire();
      counters.llmCalls++;
      const r = await inner.completeJson(o);
      if (!r.ok && r.error.kind === "rate_limit") counters.llmRateLimited++;
      return r;
    },
  };
}

/** Wrap a WorkerRunner the same way (a worker run is one provider request stream; it takes one token to START). */
export function limitedWorker(inner: WorkerRunner, bucket: TokenBucket, counters: CallCounters = newCounters()): WorkerRunner {
  return async (task, model, opts) => {
    await bucket.acquire();
    counters.workerCalls++;
    const r = await inner(task, model, opts);
    if (r.failure === "provider_rate_limit") counters.workerRateLimited++;
    return r;
  };
}
