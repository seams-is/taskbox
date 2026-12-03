// taskbox confirm: what waits for an admin's yes at the box's own screen, each with a typed yes. Refused over SSH, mosh, tmux and any terminal that isn't the screen's.
// Answers go to the guard through root's admin spool.
import type { BoxCtx, CommandSpec, Outcome } from "../command.ts";
import { settings as text, settings as settingsText } from "../copy/index.ts";

const PENDING_ID = /^pc_[0-9A-HJKMNP-TV-Z]{26}$/;
const PAGE = 20;

// Every line of a change a page at a time: the yes comes after the last line, so nothing applies unshown.
export async function showAll(c: BoxCtx, lines: readonly string[], paged: boolean): Promise<void> {
  for (let i = 0; i < lines.length; i += PAGE) {
    for (const l of lines.slice(i, i + PAGE)) c.say(`  ${l}`);
    const left = lines.length - i - PAGE;
    if (paged && left > 0) await c.ask(text.confirmMoreLines(left, left === 1 ? "" : "s"));
  }
}

async function closure(c: BoxCtx, refuse: string | undefined): Promise<{ exit: number; done: boolean } | undefined> {
  const { appendAdmin, eventLog } = await import("../core/events.ts");
  const { idOf } = await import("../core/ids.ts");
  const { rootStateOf } = await import("../core/paths.ts");
  const { CONFIRM_ID, closureShows, reopen } = await import("../pfstarts.ts");
  const root = c.ops.rootUid ?? 0;
  const by = c.env.SUDO_USER || "admin";
  const shows = closureShows(c.p, root);
  if (!shows || (refuse !== undefined && refuse !== CONFIRM_ID)) return undefined;
  const events = eventLog("guard", { dir: rootStateOf(c.p).events, owner: root }, c.ops.sys);
  if (refuse !== undefined) {
    const id = idOf("ev", c.ops.sys.now());
    appendAdmin(rootStateOf(c.p).admins, { id, name: by });
    events.write({ id, type: "confirm.declined", actor: text.confirmAdminWho, subject: CONFIRM_ID, text: text.confirmTrialDeclinedEvent });
    c.say(text.confirmTrialLeftClosed);
    return { exit: 0, done: false };
  }
  c.say(text.confirmTrialHeading(CONFIRM_ID));
  for (const l of shows) c.say(`  ${l}`);
  if ((await c.ask(text.confirmTrialAsk)).trim().toLowerCase() !== "yes") {
    c.say(text.confirmNothingChanged);
    return { exit: 1, done: false };
  }
  try {
    const done = await reopen({ sys: c.ops.sys, paths: c.p, rootUid: root, ...(c.cu !== undefined ? { serviceUid: c.cu } : {}), by, events });
    c.say(done ? text.confirmTrialOn : text.confirmNotClosed);
    return { exit: 0, done };
  } catch (e) {
    c.say(text.confirmStaysClosed(String((e as Error)?.message ?? e).replace(/[^\x20-\x7e]/g, " ").slice(0, 120)));
    return { exit: 1, done: false };
  }
}

// The first install's release keys (trust.ts), a typed yes for each: until all are yes the box takes no update and starts no workspace.
export const TRUST_ID = "release-keys";
export async function firstTrust(c: BoxCtx, refuse: string | undefined): Promise<{ exit: number; done: boolean } | undefined> {
  const { readTrust, writeTrust } = await import("../trust.ts");
  const root = c.ops.rootUid ?? 0;
  const r = readTrust(c.p, root);
  if (r.kind !== "ok" || r.value.confirmed || (refuse !== undefined && refuse !== TRUST_ID)) return undefined;
  if (refuse !== undefined) {
    c.say(text.confirmKeysLeftWaiting);
    return { exit: 0, done: false };
  }
  c.say(text.confirmKeysHeading(TRUST_ID));
  for (const fp of r.value.signers) {
    c.say(`  ${fp}`);
    if ((await c.ask(text.confirmKeysAsk)).trim().toLowerCase() !== "yes") {
      c.say(text.confirmKeysUnchecked);
      return { exit: 1, done: false };
    }
  }
  const by = (c.env.SUDO_USER || "admin").replace(/[^a-z0-9_.-]/g, "").slice(0, 32) || "admin";
  writeTrust(c.p, { ...r.value, confirmed: { at: c.ops.sys.now(), by } }, { rootUid: root, ...(c.chown ? { chown: c.chown } : {}) });
  c.say(text.confirmKeysChecked);
  return { exit: 0, done: true };
}

async function confirm(c: BoxCtx): Promise<Outcome> {
  const { atBoxScreen } = await import("../ops.ts");
  const screen = await atBoxScreen(c.ops.sys, c.env);
  if (screen) {
    const line = text.confirmNotAtScreen(screen);
    c.say(line);
    c.say(text.confirmNextAtBox);
    return { exit: 1, error: { code: "refused-over-ssh", message: line, fix: null, who: "at-the-box" } };
  }
  const { bootId, monoNow } = await import("../core/boot.ts");
  const { rootStateOf } = await import("../core/paths.ts");
  const { readPending, waiting } = await import("../core/pending.ts");
  const { askGuard } = await import("../opcmd.ts");
  const { readState, settingsFiles } = await import("../settings/inforce.ts");
  const sys = c.ops.sys;
  const root = c.ops.rootUid ?? 0;
  const admin = (c.env.SUDO_USER || "admin").replace(/[^a-z0-9_.-]/g, "").slice(0, 32) || "admin";
  const refuse = typeof c.opts.refuse === "string" ? c.opts.refuse : undefined;
  const ft = await firstTrust(c, refuse);
  if (ft && (refuse !== undefined || ft.exit !== 0)) return ft.exit;
  const pf0 = await closure(c, refuse);
  const pf = pf0 ?? (ft ? { exit: ft.exit, done: ft.done } : undefined);
  if (pf && refuse !== undefined) return pf.exit;
  const pend = readPending(rootStateOf(c.own).pending, root);
  if (pend.kind === "bad") c.say(text.confirmWaitingUnreadable(pend.why, pf ? text.confirmOnlyClosureShown : text.confirmNothingChangedShort));
  const at = { wall: sys.now(), mono: await monoNow(sys), boot: await bootId(sys) };
  const items = (pend.kind === "ok" ? waiting(pend.value, at) : []).filter((x) => refuse === undefined || x.id === refuse);
  if (pf && !items.length) return pend.kind === "bad" ? 1 : pf.exit;
  if (!items.length) {
    if (pend.kind === "bad") return 1;
    c.say(refuse ? text.confirmNothingNamed(refuse) : text.confirmNothingWaits);
    return { exit: refuse ? 1 : 0, result: { waiting: [] } };
  }
  let failed = pf ? pf.exit !== 0 : false;
  let done = 0;
  let settings = false;
  for (const item of items) {
    c.say(text.confirmItemHeading(item.id, item.actor, item.shows.length > PAGE ? text.confirmItemLines(item.shows.length) : ""));
    await showAll(c, item.shows, !refuse);
    const yes = refuse ? false : (await c.ask(text.confirmItemAsk)).trim().toLowerCase() === "yes";
    if (!yes && !refuse) {
      c.say(text.confirmItemLeftWaiting(item.id));
      continue;
    }
    const a = await askGuard(c, "admin", "confirm", { id: item.id, yes, admin });
    if (!a.ok) {
      failed = true;
      continue;
    }
    c.say(`  ${a.outcome.said}`);
    if (!a.outcome.ok) {
      failed = true;
      continue;
    }
    done++;
    if (yes && item.kind === "settings") settings = true;
  }
  if (settings) {
    const files = settingsFiles(rootStateOf(c.own).dir);
    for (let i = 0; i < 20; i++) {
      const s = readState(files, root);
      if (s.kind === "ok" && !s.value.confirmed?.length) break;
      await sys.sleep(500);
    }
    const s = readState(files, root);
    c.say(s.kind === "ok" && !s.value.confirmed?.length ? (s.value.problem?.sha ? text.confirmSettingsNotApplied(s.value.problem.why) : text.confirmSettingsApplied) : text.confirmGuardNotYet);
  }
  const did = refuse ? (done ? text.confirmRefusedOne : text.confirmNothingChanged) : done ? text.confirmConfirmed(done, done === 1 ? "" : "s") : text.confirmNothingChanged;
  return { exit: failed ? 1 : 0, changed: done > 0 || (pf?.done ?? false), did };
}

export const commands: CommandSpec[] = [
  {
    path: ["confirm"],
    summary: text.confirmListHeading,
    who: ["admin"],
    root: true,
    typed: true,
    flags: ["json"],
    options: [{ name: "--refuse", value: settingsText.valueId, check: (v) => /^[a-z][a-z0-9-]{0,40}$/.test(v) || PENDING_ID.test(v) }],
    run: confirm,
  },
];
