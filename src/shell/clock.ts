// The one module that reads the real time or waits on it. Everything else takes a Clock, so in a test
// the fake clock (test/shell-kit.ts) drives every timer. test/clock.test.ts fails if a timer is called
// anywhere else in src.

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

// The engine's one timer for its periodic work (the turn, peer reads, the listener, GitHub's probe, the
// restarter, the bundle watch, the export). Each job runs every its ms on a grid of beats from when the ticker
// was made, so jobs share a wakeup. The timer is armed only for the next job due, and only while there is one,
// and like setInterval it never holds the process open. A Mac that slept runs each job once when it wakes. The
// times are the wall clock's, so a clock set back never stalls a job: the timer waits at most a job's period,
// and a job due further off than its period runs then.
export class Ticker {
  private jobs = new Set<{ every: number; due: number; f: () => void }>();
  private disarm?: () => void;
  private readonly origin: number;
  wakeups = 0; // the timer's firings: taskbox's own count (bench.test.ts)

  constructor(private clock: Pick<Clock, "now" | "after">, readonly beat: number) {
    this.origin = clock.now();
  }

  // ms: a whole number of beats; anything else is a bug.
  every(ms: number, f: () => void): () => void {
    // not copy: a programming error in taskbox's own code, caught by its tests
    if (!(ms >= this.beat) || ms % this.beat) throw new Error(`a ticker job runs every whole number of ${this.beat} ms beats, not ${ms}`);
    const j = { every: ms, due: this.onGrid(this.clock.now() + ms), f };
    this.jobs.add(j);
    this.arm();
    return () => {
      if (this.jobs.delete(j)) this.arm();
    };
  }

  private onGrid(t: number): number {
    return this.origin + Math.max(1, Math.round((t - this.origin) / this.beat)) * this.beat;
  }

  private arm(): void {
    this.disarm?.();
    this.disarm = undefined;
    if (!this.jobs.size) return;
    let next = Infinity;
    let most = Infinity;
    for (const j of this.jobs) (next = Math.min(next, j.due)), (most = Math.min(most, j.every));
    this.disarm = this.clock.after(Math.min(most, Math.max(0, next - this.clock.now())), this.fire, { unref: true });
  }

  private fire = (): void => {
    this.disarm = undefined;
    this.wakeups++;
    const now = this.clock.now();
    const due = [...this.jobs].filter((j) => j.due <= now || j.due - now > j.every);
    for (const j of due) if (j.due > now) j.due = now; // the clock was set back
    for (const j of due) while (j.due <= now) j.due += j.every;
    this.arm();
    // Each job runs, whichever throws: the first failure is thrown after, as a timer's would be.
    let failed: { e: unknown } | undefined;
    for (const j of due) {
      if (!this.jobs.has(j)) continue;
      try {
        j.f();
      } catch (e) {
        failed ??= { e };
      }
    }
    if (failed) throw failed.e;
  };
}

export async function within<T>(c: Pick<Clock, "sleep">, p: Promise<T>, ms: number): Promise<T | undefined> {
  const stop = new AbortController();
  try {
    return await Promise.race([p, c.sleep(ms, stop.signal).then(() => undefined)]);
  } finally {
    stop.abort();
  }
}

export const hhmm = (ms: number): string => new Date(ms).toTimeString().slice(0, 5);
