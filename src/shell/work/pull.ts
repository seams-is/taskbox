// Images, downloaded once per Mac however many jobs and warm VMs wait for one, and judged by progress, never
// by a clock: a slow link finishes, a stuck one fails. Tart 2.41 resumes within one pull (its own retries reuse
// the same temporary folder and keep the layers already written), but any other Tart command deletes a partial
// download nothing holds, and Workshop runs one every turn. So a pull that moves is never ended.
import type { Child } from "./proc.ts";
import { exitText } from "./proc.ts";
import type { Tart } from "./tart.ts";
import type { Clock } from "../clock.ts";
import { say } from "../../copy/copy.ts";
import { DISK_FLOOR_GB, IMAGE_UNPACKED_TIMES, sizeText } from "../limits.ts";

// No progress for this long ends a pull. Progress is Tart's percent of the compressed bytes fetched changing:
// Tart prints each new whole percent, so the largest image (about 30 GB) still moves every 20 min at 250 KB/s,
// and Tart's own retries (5 tries, each with a network timeout of a minute or so) fit well inside it. Other
// lines (a retry's words) are not progress: a pull that only talks is stalled.
export const STALL_MS = 20 * 60_000;

// Tart's progress lines, as it writes them to anything but a CI log: "0%", then each new percent as an update
// of that line ("ESC[1A", CR, "ESC[J", "42%"). proc.ts splits at the CR; the escapes go here, so "42%" is seen.
const ESCAPES = /\x1b\[[0-9;?]*[A-Za-z]/g;

export interface PullProgress {
  percent?: number;
  gb?: number; // the download's size, as Tart says it ("pulling disk (3.1 GB compressed)")
}

// How a download ended: undefined when the image is here, what went wrong, or { full } when it wasn't started
// for want of space: then full is the whole message, to show as it is.
export type Pulled = string | { full: string } | undefined;

// What a waiter is given: the image's download ending (null once it left), and a way to stop waiting.
export interface Waiting {
  done: Promise<Pulled | null>;
  leave(): void;
}

interface Pull {
  child?: Child;
  progress: PullProgress;
  said: string[];
  waiters: Set<(p: PullProgress) => void>;
  done: Promise<Pulled>;
  halted?: boolean;
  noRoom?: string;
}

export const progressText = (p: PullProgress) => (p.percent === undefined ? "" : p.gb ? say("pull.progress-of", { percent: p.percent, size: p.gb }) : say("pull.progress", { percent: p.percent }));

export class Pulls {
  private live = new Map<string, Pull>();
  constructor(
    private tart: Tart,
    private clock: Pick<Clock, "after">,
    private freeBytes: () => number | undefined = () => undefined,
  ) {}

  // How many downloads are going on now.
  get pulling(): number {
    return this.live.size;
  }

  // The image here, pulled if it isn't. Every caller for the same image shares one pull, and each hears its
  // progress. Leaving stops the waiting only: the pull goes on, for whoever needs the image next.
  get(image: string, onProgress: (p: PullProgress) => void = () => {}): Waiting {
    let p = this.live.get(image);
    if (!p) {
      const q: Pull = { progress: {}, said: [], waiters: new Set(), done: Promise.resolve(undefined) };
      q.done = this.pull(image, q).finally(() => this.live.delete(image));
      this.live.set(image, q);
      p = q;
    }
    const pull = p;
    pull.waiters.add(onProgress);
    if (pull.progress.percent !== undefined) onProgress(pull.progress);
    let left: (v: null) => void = () => {};
    const leaving = new Promise<null>((r) => (left = r));
    return {
      done: Promise.race([pull.done, leaving]).finally(() => pull.waiters.delete(onProgress)),
      leave: () => {
        pull.waiters.delete(onProgress);
        left(null);
      },
    };
  }

  // The process is ending: every pull ends with it.
  halt(): void {
    for (const p of this.live.values()) {
      p.halted = true;
      p.child?.kill("KILL");
    }
  }

  // An image already here is used as it is. For Workshop's own images that is exact: they are named by digest
  // (order.ts), so a new digest is a new name and comes down fresh. A tag a person gave is used as first pulled.
  // When Tart names the download's size, before the disk's bytes come: the image unpacked must leave
  // DISK_FLOOR_GB free, besides the other downloads going on. Otherwise why not, and the pull ends.
  private roomFor(image: string, gb: number): string | undefined {
    const free = this.freeBytes();
    if (free === undefined) return undefined;
    const others = [...this.live.entries()].filter(([i]) => i !== image).reduce((n, [, q]) => n + (q.progress.gb ?? 0), 0);
    const need = (gb + others) * IMAGE_UNPACKED_TIMES * 1e9;
    if (free - need >= DISK_FLOOR_GB * 1e9) return undefined;
    return say("bounds.no-room-image", { image, size: say("unit.gb", { n: gb }), need: say("unit.gb", { n: Math.ceil(gb * IMAGE_UNPACKED_TIMES) }), free: sizeText(Math.max(0, free)), floor: say("unit.gb", { n: DISK_FLOOR_GB }) });
  }

  private async pull(image: string, p: Pull): Promise<Pulled> {
    if ((await this.tart.list())?.some((v) => v.Source?.toLowerCase() === "oci" && v.Name === image)) return undefined;
    if (p.halted) return say("pull.stopping");
    let stalled = false;
    let stop = () => {};
    const watch = () => {
      stop();
      stop = this.clock.after(STALL_MS, () => {
        stalled = true;
        child.kill("KILL");
      });
    };
    const child = this.tart.pulling(image, (l) => {
      const line = l.replace(ESCAPES, "").trim();
      if (!line) return;
      const gb = /^pulling disk \(([\d.]+) GB/.exec(line)?.[1];
      const pc = /^(\d{1,3})%$/.exec(line)?.[1];
      if (!gb && !pc) {
        p.said = [...p.said, line].slice(-5);
        return;
      }
      if (gb && !p.noRoom) {
        p.noRoom = this.roomFor(image, Number(gb));
        if (p.noRoom) return child.kill("KILL");
      }
      const was = p.progress.percent;
      p.progress = gb ? { gb: Number(gb), percent: 0 } : { ...p.progress, percent: Number(pc) };
      if (p.progress.percent === was) return;
      watch();
      for (const w of p.waiters) w(p.progress);
    });
    p.child = child;
    watch();
    const exit = await child.exited;
    stop();
    if (p.noRoom) return { full: p.noRoom };
    if ("code" in exit && exit.code === 0) return undefined;
    const at = progressText(p.progress);
    if (stalled) return at ? say("pull.stalled-at", { min: STALL_MS / 60_000, at }) : say("pull.stalled", { min: STALL_MS / 60_000 });
    if (p.halted) return say("pull.stopping");
    // Never an empty reason: how Tart ended, and its last words or that it said none.
    const said = p.said.join(" / ").slice(-300);
    return at ? say("pull.tart-ended-at", { exit: exitText(exit), at, said: said || say("words.said-nothing") }) : say("pull.tart-ended", { exit: exitText(exit), said: said || say("words.said-nothing") });
  }
}
