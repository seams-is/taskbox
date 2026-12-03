// Everything the guard does beside its pf tick is a pass. A pass is never awaited by the tick, so a
// slow or failing pass never holds up pf.
import type { Config, Paths } from "../config.ts";
import type { Log } from "../log.ts";
import type { Sys } from "../sys.ts";
import { guard as guardText } from "../copy/index.ts";

export type Job = () => Promise<unknown>;

export interface GuardPass {
  name: string;
  at: "before" | "after" | "tick";
  start?(now: number): Job | undefined;
  // Called on every tick, running or not, so a pass keeps its own time.
  next(now: number, running: boolean): Job | undefined;
}

export interface PassCtx {
  sys: Sys;
  cfg: Config;
  p: Paths;
  log: Pick<Log, "write">;
  writer: boolean; // the guard under its current label, the one writer of root's state
  rootUid?: number;
  ws?: () => Promise<unknown>;
  chown?: (path: string, uid: number, gid: number) => void; // tests only: the guard runs as root and uses lchown
}

export interface PassMaker {
  name: string;
  make(c: PassCtx): GuardPass | undefined;
}

// The order is kept in each pass's own file, so two packages adding passes never edit one shared line.
export interface PlacedMaker extends PassMaker {
  order: number;
}

// A maker that throws leaves its pass out, so one bad pass never stops the guard before its first pf pass.
export function makePasses(makers: readonly PassMaker[], c: PassCtx, log: (line: string) => void, problems: Map<string, string> = new Map()): GuardPass[] {
  const out: GuardPass[] = [];
  for (const m of makers) {
    try {
      const p = m.make(c);
      if (p) out.push(p);
    } catch (e) {
      const why = guardText.passCouldntStart(m.name, String((e as Error)?.message ?? e).slice(0, 120));
      log(why);
      problems.set(m.name, why);
    }
  }
  return out;
}

export class Passes {
  private running = new Map<string, Promise<unknown>>();
  private counts = new Map<string, number>();
  private fromAsk = new Set<string>(); // last failure came from start or next
  constructor(
    private list: readonly GuardPass[],
    private clock: Pick<Sys, "now">,
    private log: (line: string) => void = () => {},
    private failed: Map<string, string> = new Map(),
  ) {
    const names = list.map((p) => p.name);
    if (new Set(names).size !== names.length) throw new Error(guardText.passesShareName);
  }
  private run(p: GuardPass, job: Job | undefined): void {
    if (!job || this.running.has(p.name)) return;
    let promise: Promise<unknown>;
    try {
      promise = Promise.resolve(job());
    } catch (e) {
      promise = Promise.reject(e);
    }
    this.running.set(
      p.name,
      promise
        .then(
          () => this.cleared(p.name),
          (e) => this.failure(p.name, e),
        )
        .finally(() => this.running.delete(p.name)),
    );
  }
  private failure(name: string, e: unknown): void {
    const why = String((e as Error)?.message ?? e).replace(/[^\x20-\x7e]/g, " ").slice(0, 120);
    const was = this.counts.get(name) ?? 0;
    if (!was) this.log(guardText.passFailed(name, why));
    this.counts.set(name, was + 1);
    this.failed.set(name, guardText.passFailedTimes(name, was ? guardText.passTimes(was + 1) : "", why));
  }
  private cleared(name: string): void {
    if (!this.counts.has(name)) return;
    this.counts.delete(name);
    this.failed.delete(name);
  }
  begin(stage: "before" | "after"): void {
    for (const p of this.list) if (p.at === stage) this.run(p, this.ask(p, () => p.start?.(this.clock.now())));
  }
  tick(): void {
    const now = this.clock.now();
    for (const p of this.list) this.run(p, this.ask(p, () => p.next(now, this.running.has(p.name))));
  }
  // A pass whose start or next throws skips this turn; the others run.
  private ask(p: GuardPass, f: () => Job | undefined): Job | undefined {
    try {
      const job = f();
      if (this.fromAsk.delete(p.name)) this.cleared(p.name);
      return job;
    } catch (e) {
      this.failure(p.name, e);
      this.fromAsk.add(p.name);
      return undefined;
    }
  }
  problems(): string[] {
    return [...this.failed.values()];
  }
  // By name, so a problem is told once per pass, whatever its line says each time.
  problemsByPass(): Map<string, string> {
    return new Map(this.failed);
  }
  async settle(): Promise<void> {
    await Promise.all([...this.running.values()]);
  }
  get names(): string[] {
    return this.list.map((p) => p.name);
  }
}

export function everyPass(name: string, at: "before" | "after", ms: number, job: Job): GuardPass {
  let last = 0;
  return {
    name,
    at,
    start(now) {
      last = now;
      return job;
    },
    next(now) {
      if (now - last < ms) return undefined;
      last = now;
      return job;
    },
  };
}
