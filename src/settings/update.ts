// The update settings. The channel is a box key in the overlay; moving to beta is a guarded change.
import type { Channel } from "../release.ts";
import type { Config } from "./core.ts";

export interface UpdateSettings {
  auto: boolean;
  window: string; // "HH:MM-HH:MM", the box's own time; a window may cross midnight
  delayHours: number;
  drainMinutes: number;
  proveMinutes: number;
  channel: Channel;
}

// delayHours, unset: stable waits a day after a release is published, beta takes it at once, so beta boxes try each release first.
export const DEFAULT_DELAY_HOURS = { stable: 24, beta: 0 } as const;
export const DEFAULT_UPDATE: UpdateSettings = { auto: true, window: "02:00-05:00", delayHours: DEFAULT_DELAY_HOURS.stable, drainMinutes: 60, proveMinutes: 60, channel: "stable" };
const WINDOW = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/;
const BOUNDS = { delayHours: [0, 720], drainMinutes: [1, 600], proveMinutes: [5, 120] } as const;

export function checkUpdate(c: Pick<Config, "update">): void {
  if (!("update" in c) || c.update === undefined) return;
  const u = c.update as Record<string, unknown>;
  if (!u || typeof u !== "object" || Array.isArray(u)) throw new Error("taskbox.json: update is the update settings");
  for (const k of Object.keys(u)) if (!Object.hasOwn(DEFAULT_UPDATE, k)) throw new Error(`taskbox.json: update.${k.replace(/[^\x20-\x7e]/g, "").slice(0, 40)} isn't an update setting`);
  if ("auto" in u && typeof u.auto !== "boolean") throw new Error("taskbox.json: update.auto is true or false");
  if ("window" in u && (typeof u.window !== "string" || !WINDOW.test(u.window) || windowOf(u.window).from === windowOf(u.window).to)) throw new Error("taskbox.json: update.window is a time range in the box's own time, such as 02:00-05:00");
  if ("channel" in u && u.channel !== "stable" && u.channel !== "beta") throw new Error("taskbox.json: update.channel is stable or beta");
  for (const [k, [lo, hi]] of Object.entries(BOUNDS)) {
    if (k in u && (!Number.isInteger(u[k]) || (u[k] as number) < lo || (u[k] as number) > hi)) throw new Error(`taskbox.json: update.${k} is a whole number, ${lo} to ${hi}`);
  }
}

export function updateOf(c: Pick<Config, "update"> | undefined): UpdateSettings {
  const set = (c?.update ?? {}) as Partial<UpdateSettings>;
  const u = { ...DEFAULT_UPDATE, ...set };
  return set.delayHours === undefined ? { ...u, delayHours: DEFAULT_DELAY_HOURS[u.channel] } : u;
}

export function windowOf(w: string): { from: number; to: number } {
  const m = WINDOW.exec(w)!;
  return { from: Number(m[1]) * 60 + Number(m[2]), to: Number(m[3]) * 60 + Number(m[4]) };
}

export function inWindow(w: string, at: number, offsetMin: number): { open: boolean; endsAt?: number } {
  const { from, to } = windowOf(w);
  const local = Math.floor((at + offsetMin * 60_000) / 60_000);
  const minute = ((local % 1440) + 1440) % 1440;
  const open = from < to ? minute >= from && minute < to : minute >= from || minute < to;
  if (!open) return { open: false };
  const left = (to - minute + 1440) % 1440;
  return { open: true, endsAt: (local + left) * 60_000 - offsetMin * 60_000 };
}
