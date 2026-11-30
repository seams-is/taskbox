// The guard's passes from v2, moved onto the registry as they were: the workspaces pass every tick,
// first before the guard's first pf pass; the loop's watch every full pass; tailscaled's log every
// full pass, and sooner once it grows fast (tslog.ts); tailscaled's watch every tick.
import { everyPass, type GuardPass, type PlacedMaker } from "../core/passes.ts";
import { GUARD_FULL_MS, settler, tailscaledWatch, workspaceRunner } from "../guard.ts";
import { FAST_GROWTH, TailscaledLogKeeper } from "../tslog.ts";
import { newLoopWatch, watchLoop } from "../loopwatch.ts";

export const workspacesPass: PlacedMaker = {
  name: "workspaces",
  order: 200,
  make(c) {
    const run = c.ws ?? workspaceRunner({ sys: c.sys, cfg: c.cfg, p: c.p }, c.log);
    return { name: "workspaces", at: "before", start: () => run, next: () => run };
  },
};

export const loopWatchPass: PlacedMaker = {
  name: "loop-watch",
  order: 210,
  make(c) {
    const lw = newLoopWatch();
    const settle = settler(c.sys, c.p, c.log);
    return everyPass("loop-watch", "after", GUARD_FULL_MS, () =>
      settle()
        .catch(() => undefined)
        .then(() => watchLoop(c.sys, c.p, lw))
        .then((did) => did && c.log.write(did))
        .catch(() => undefined),
    );
  },
};

export const tailscaledLogPass: PlacedMaker = {
  name: "tailscaled-log",
  order: 220,
  make(c): GuardPass {
    const keeper = new TailscaledLogKeeper(c.sys, c.p);
    let err: string | undefined;
    let keptAt = 0;
    const job = () =>
      keeper.pass().then(
        (said) => {
          if (said) c.log.write(said);
          err = undefined;
        },
        (e: unknown) => {
          // Said once until a pass works again, rather than every minute.
          const why = `couldn't keep tailscaled's log: ${String((e as Error)?.message ?? e).slice(0, 120)}`;
          if (why !== err) c.log.write(why);
          err = why;
        },
      );
    return {
      name: "tailscaled-log",
      at: "after",
      start(now) {
        keptAt = now;
        return job;
      },
      next(now, running) {
        if (now - keptAt >= GUARD_FULL_MS) {
          keptAt = now;
          return job;
        }
        if (!running && keeper.growth() >= FAST_GROWTH) return job;
        return undefined;
      },
    };
  },
};

export const tailscaledPass: PlacedMaker = {
  name: "tailscaled",
  order: 230,
  make(c) {
    const run = tailscaledWatch(c.sys, c.p, c.log);
    return { name: "tailscaled", at: "tick", next: () => run };
  },
};

