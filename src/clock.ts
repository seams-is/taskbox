// The one module that reads the real time or waits on it. Everything else takes a Clock (every Sys is
// one), so in a test the fake clock (test/fake.ts) drives every timer. test/clock.test.ts fails if a
// timer is called anywhere else in src.

export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  after(ms: number, f: () => void, o?: { unref?: boolean }): () => void;
  every(ms: number, f: () => void): () => void;
  timeout(ms: number): AbortSignal;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((r) => {
      if (signal?.aborted) return r();
      const t = setTimeout(r, ms);
      signal?.addEventListener("abort", () => (clearTimeout(t), r()), { once: true });
    }),
  after(ms, f, o = {}) {
    const t = setTimeout(f, ms);
    if (o.unref) t.unref();
    return () => clearTimeout(t);
  },
  every(ms, f) {
    const t = setInterval(f, ms);
    t.unref();
    return () => clearInterval(t);
  },
  timeout: (ms) => AbortSignal.timeout(ms),
};

export const monotonicMs = (): number => performance.now();

export async function within<T>(c: Pick<Clock, "sleep">, p: Promise<T>, ms: number): Promise<T | undefined> {
  const stop = new AbortController();
  try {
    return await Promise.race([p, c.sleep(ms, stop.signal).then(() => undefined)]);
  } finally {
    stop.abort();
  }
}

// For code that must stay synchronous, such as a child taking its lease (core/child.ts).
export function waitSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export const hhmm = (ms: number): string => new Date(ms).toTimeString().slice(0, 5);
