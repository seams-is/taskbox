// The update settings. The channel is a box key in the overlay; moving to beta is a guarded change.
import { type Channel, channelOf } from "../release.ts";
import type { Config } from "./core.ts";
import { settings as settingsText } from "../copy/index.ts";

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
  if (!u || typeof u !== "object" || Array.isArray(u)) throw new Error(settingsText.updateObject);
  for (const k of Object.keys(u)) if (!Object.hasOwn(DEFAULT_UPDATE, k)) throw new Error(settingsText.updateNotASetting(k.replace(/[^\x20-\x7e]/g, "").slice(0, 40)));
  if ("auto" in u && typeof u.auto !== "boolean") throw new Error(settingsText.updateAuto);
  if ("window" in u && (typeof u.window !== "string" || !WINDOW.test(u.window) || windowOf(u.window).from === windowOf(u.window).to)) throw new Error(settingsText.updateWindow);
  if ("channel" in u && u.channel !== "stable" && u.channel !== "beta") throw new Error(settingsText.updateChannel);
  for (const [k, [lo, hi]] of Object.entries(BOUNDS)) {
    if (k in u && (!Number.isInteger(u[k]) || (u[k] as number) < lo || (u[k] as number) > hi)) throw new Error(settingsText.updateWhole(k, lo, hi));
  }
}

// installed: the release the box runs. Unless its settings name a channel, a box on a release candidate follows release candidates.
export function updateOf(c: Pick<Config, "update"> | undefined, installed?: string): UpdateSettings {
  const set = (c?.update ?? {}) as Partial<UpdateSettings>;
  const u = { ...DEFAULT_UPDATE, ...(installed !== undefined && channelOf(installed) === "beta" ? { channel: "beta" as const } : {}), ...set };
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
