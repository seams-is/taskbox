// Every time the engine judges by. Time is always passed in; the engine never reads a clock.
const S = 1000;
const M = 60 * S;
const H = 60 * M;
const D = 24 * H;

export const READ_EVERY_MS = 15 * S; // each Mac reads each paired Mac's status (peers.ts)
// A log read with nothing new is held at most this long (agent.ts logWhen), for a follow here or from a paired
// Mac: under the 10 s a peer listener's connection may stay quiet (Bun.serve's idleTimeout, net.ts).
export const LOG_WAIT_MS = 8 * S;
export const STALE_MS = 40 * S; // no answer for 40 s: Stale, greyed with its age (peers.ts STALE_MS)
export const LOST_MS = 3 * M; // no answer for 3 min: Offline or Waiting for login; items "lost contact"
export const CODE_MS = 5 * M; // a pairing code is good for 5 min
export const ENDING_MS = 15 * M; // cleanup's own deadline
// After the executor's own check finds no room (W15), the item waits this long before it is tried again, doubling
// each time to NO_ROOM_MAX_MS; an item of taskbox's ending frees room and lets it try at once.
export const NO_ROOM_MS = 15 * S;
export const NO_ROOM_MAX_MS = 2 * M;
export const START_MS = 45 * M; // Starting's phase deadline (beat.ts "starting a VM")
export const RUN_LEASE_MS = 3 * M; // Running's lease, renewed by each beat (beat.ts "waiting for a job")
export const JOB_MAX_MS = 24 * H; // the longest a job runs, in time the Mac was awake, whatever it asked for (W8, W16)
export const BEAT_GRACE_MS = 5 * M; // a heartbeat past its deadline plus this reads Failing (beat.ts)
export const RESTARTS_TO_REPORT = 3; // restarts within the window read Failing (beat.ts)
export const RESTARTS_WINDOW_MS = 6 * H;
export const SKEW_MS = 5 * M; // a signed request more than 5 min off is refused
// Connect GitHub (GH1-GH6): the person has 10 minutes in the browser to make the App, and the connect's lease adds
// a minute, so the shell's own wait always ends first; then up to 2 minutes to check the App GitHub sent back.
export const CONNECT_WAIT_MS = 10 * M;
export const CONNECT_MS = CONNECT_WAIT_MS + M;
export const CONNECT_CHECK_MS = 2 * M;
// Services: a set lifetime, required, with a default and a ceiling; live only while outside checks pass.
export const SERVICE_DEFAULT_MS = 1 * H; // how long a service lives unless asked otherwise
export const SERVICE_MIN_MS = 1 * M;
export const SERVICE_MAX_MS = 24 * H; // never further than this from now, extended or not
export const SERVICE_START_MS = 5 * M; // live within this, or it fails
export const SERVICE_CHECK_MS = 2 * M; // live with no passing outside check this long: it fails
export const SERVICE_CLOSING_MS = 5 * M; // closing's own deadline: then the VM is force-stopped
// What a Mac keeps of finished work (B.prune, W.files, invariant 20): each finished job's record 30 days, and at
// most 5,000 of them, oldest gone first; a closed service's record 30 days; a job's folder (its code, log and
// outputs) 7 days, a private job's 24 h, or less once fetched.
export const KEPT_MS = 30 * D;
export const KEPT_MAX = 5000;
export const FILES_KEPT_MS = 7 * D;
export const PRIVATE_FILES_KEPT_MS = 24 * H;
// What VMs never budget of a Mac's RAM, in GB: a quarter of it, and at least 4. macOS and the person's own apps
// live there, and a guest can grow to its full size after it starts, when the pressure gate (work/guard.ts) no
// longer looks. VMs may take the rest by their configured size: a VM's guest doesn't commit its RAM up front.
export const hostReserveGB = (ramGB: number): number => Math.max(4, Math.ceil(ramGB / 4));
export const vmBudgetGB = (ramGB: number): number => Math.max(0, ramGB - hostReserveGB(ramGB));
export const MACOS_VM_LIMIT = 2; // Apple's limit per Mac

// The protocol this engine speaks. A Mac speaks its own and the one before, back to 2: there machines are named by
// their ids, which a Mac on 1 (named by names) can't read, nor this one its messages.
export const PROTOCOL = 2;
export const compatible = (a: number, b: number) => a >= 2 && b >= 2 && Math.abs(a - b) <= 1;

// "4.10.0" > "4.9.2"; a pre-release sorts before its release.
export function cmpVersion(a: string, b: string): number {
  const parse = (v: string) => {
    const [core = "", pre] = v.replace(/^v/, "").split("-", 2);
    return { nums: core.split(".").map((n) => Number(n) || 0), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d) return Math.sign(d);
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  // Each dotted part of the pre-release in turn, numbers as numbers (semver 11.4): rc.10 is after rc.9.
  const a1 = x.pre.split(".");
  const b1 = y.pre.split(".");
  for (let i = 0; i < Math.max(a1.length, b1.length); i++) {
    const p = a1[i];
    const q = b1[i];
    if (p === q) continue;
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const n = /^\d+$/.test(p);
    const m = /^\d+$/.test(q);
    if (n && m) return Math.sign(Number(p) - Number(q));
    if (n !== m) return n ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}
