// The guard's pass over connect and the key keeper: ended connects cleaned up, keeper counts into root's event log as key.used each hour once.
import { github } from "../copy/index.ts";
import { existsSync, readFileSync } from "node:fs";
import { uidOf } from "../accounts.ts";
import { cleanEndedConnects } from "../connectflow.ts";
import { GUARD_FULL_MS } from "../guard.ts";
import { BROKER_ACCOUNT } from "../keys.ts";
import { Log } from "../log.ts";
import { join } from "node:path";
import { eventLog, type EventLog } from "../core/events.ts";
import { everyPass, type PlacedMaker } from "../core/passes.ts";
import { rootStateOf } from "../core/paths.ts";
import { isObj, readOwnedJson, writeOwnedText } from "../core/rootfile.ts";
import { brokerPathsOf } from "../keys.ts";

const HOUR = /^\d{4}-\d{2}-\d{2}T\d{2}$/;

export function usedToEvents(o: { usedFile: string; mark: string; rootUid?: number; chown?: (p: string, u: number, g: number) => void }, events: Pick<EventLog, "write">): string[] {
  let text = "";
  try {
    text = readFileSync(o.usedFile, "utf8").slice(-256 * 1024);
  } catch {
    return [];
  }
  const m = readOwnedJson(o.mark, { owner: o.rootUid ?? 0, max: 1024 }, (v) => (isObj(v) && typeof v.hour === "string" && HOUR.test(v.hour) ? (v as { hour: string }) : "not a mark"));
  let last = m.kind === "ok" ? m.value.hour : "";
  const done: string[] = [];
  for (const line of text.split("\n")) {
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObj(v) || v.type !== "key.used" || typeof v.hour !== "string" || !HOUR.test(v.hour) || v.hour <= last || !isObj(v.counts)) continue;
    const counts = Object.fromEntries(Object.entries(v.counts).filter(([k, n]) => /^[a-z-]{1,30}(\.refused)?$/.test(k) && Number.isSafeInteger(n)).slice(0, 20)) as Record<string, number>;
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    events.write({ type: "key.used", actor: "taskbox", subject: "box", text: github.keeperAnsweredInHour(total, v.hour), data: { hour: v.hour, ...counts } });
    last = v.hour;
    done.push(v.hour);
  }
  if (done.length) writeOwnedText(o.mark, `${JSON.stringify({ hour: last })}\n`, { mode: 0o644, owner: o.rootUid ?? 0, ...(o.chown ? { chown: o.chown } : {}) });
  return done;
}

export const connectPass: PlacedMaker = {
  name: "key-keeper",
  order: 1000,
  make(c) {
    if (!c.writer) return undefined;
    const s = rootStateOf(c.p);
    const root = c.rootUid ?? 0;
    const events = eventLog("guard", { dir: s.events, owner: root }, c.sys);
    return everyPass("key-keeper", "after", GUARD_FULL_MS, async () => {
      usedToEvents({ usedFile: brokerPathsOf(c.p).used, mark: join(s.dir, "key-used.json"), rootUid: root }, events);
      const pendingFile = join(s.dir, "connect-pending.json");
      if (!existsSync(pendingFile)) return;
      const uid = await uidOf(c.sys, BROKER_ACCOUNT);
      if (uid === undefined) return;
      const d = { sys: c.sys, log: new Log(), cfg: c.cfg, keys: { dir: brokerPathsOf(c.p).keys, ownerUid: uid, ownerGid: 0 }, pendingFile, rootUid: root };
      for (const l of await cleanEndedConnects(d, { dir: s.ops, owner: root })) c.log.write(l);
    });
  },
};
