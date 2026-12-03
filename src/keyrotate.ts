// GitHub's API can't make an App key, so a new key is a new App by manifest. The old App and key stay
// in use until the new one is proved; then the old App is uninstalled with its own key.
import { createHash, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { appPage, type AppRole, deleteLine, installationsOf, ROLE_NAME } from "./connect.ts";
import { bodyOf } from "./github.ts";
import { clientFor, type CodeGot, Ended, fixable, fixPage, type FlowDeps, heldKey, keptApp, makeApp, proveApp, readPendingFile, repoWants, sourceSettings, uninstallAll, waitTrue, wantsOf, writeBoxKeys, writePendingFile } from "./connectflow.ts";
import type { UnsignedHandler } from "./core/dispatch.ts";
import { listOps, type Op, type OpFolder } from "./core/ops.ts";
import { isObj, readOwnedJson, writeOwnedText, type WriteRules } from "./core/rootfile.ts";
import { dropKey, promoteKey } from "./keys.ts";
import { ROTATE } from "./optypes/keys.ts";
import { github } from "./copy/index.ts";

export const ROTATE_APP_MS = 60 * 60_000; // the manifest code's life on GitHub
export type AppPhase = "making" | "installing" | "proving" | "switching" | "retiring";
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export type RotateDeps = Omit<FlowDeps, "phase" | "confirmKeeping"> & {
  phase(p: AppPhase, text?: string): void;
  // Past switching a cancel is refused, so the op's record must show it first.
  confirmSwitching?(): Promise<void>;
  retiredFile: string;
};

function asFlow(d: RotateDeps): FlowDeps {
  return {
    ...d,
    phase: (p, a) => {
      const mine: AppPhase = p.startsWith("making") ? "making" : "installing";
      const text = a ? ("make" in a ? `make ${a.make} ${a.name}` : `open ${a.open}`) : undefined;
      d.phase(mine, text);
    },
  };
}

export async function rotateApp(d: RotateDeps, role: AppRole): Promise<number> {
  try {
    return await rotateOnce(d, role);
  } catch (e) {
    if (!(e instanceof Ended)) throw e;
    d.say(github.rotateEndedBeforeSwitch);
    return 1;
  }
}

async function rotateOnce(d: RotateDeps, role: AppRole): Promise<number> {
  const left = await finishRetired(d, role);
  if (left !== undefined) return left;
  const f = asFlow(d);
  const kept = keptApp(d.cfg, role);
  if (!kept?.inBox) return (d.say(github.rotateNoOwnApp(ROLE_NAME[role])), 1);
  const oldPem = heldKey(d, role, kept.appId);
  if (!oldPem) return (d.say(github.rotateNoKeyWithKeeper(cap(ROLE_NAME[role]), kept.appId)), 1);
  const w = wantsOf(d.cfg);
  // A new App an earlier rotation made is finished, not made again. One connect left is connect's.
  const pend = readPendingFile(d).apps[role];
  let target: { id: number; slug: string; pem: string } | undefined;
  if (pend) {
    if (pend.replacing !== kept.appId) return (d.say(github.rotateConnectUnfinished(ROLE_NAME[role], pend.slug)), 1);
    const pem = heldKey(d, role, pend.appId, true);
    if (pem) {
      d.say(github.rotateFinishingEarlier(pend.slug));
      const file = readPendingFile(d);
      file.apps[role] = { ...pend, ...(d.op ? { op: d.op } : {}) };
      writePendingFile(d, file);
      target = { id: pend.appId, slug: pend.slug, pem };
    }
  }
  const other = keptApp(d.cfg, role === "runner" ? "source" : "runner")?.appId;
  if (!target) {
    d.say(github.rotateStaysInUse(cap(ROLE_NAME[role]), kept.slug ?? github.rotateAppFallback(kept.appId)));
    target = await makeApp(f, role, other, kept.appId);
    if (!target) return 1;
  }
  const app = clientFor(d, target.id, target.pem);
  const first = await proveApp(d, role, app, repoWants(d, role, w));
  if (d.live && !d.live()) throw new Ended(github.rotateEnded);
  if (fixable(first)) {
    const page = fixPage(f, target.slug, first);
    d.phase("installing", github.rotateChildOpenUrl(page));
    d.open(page);
    d.say(github.rotateChooseRepos(repoWants(d, role, w).want.join(" and ")));
  } else d.phase("installing");
  const done = await waitTrue(f, role, app, w, first);
  if (!done.ok) return (d.say(github.rotateNotRotated(done.why, target.slug, role)), 1);
  d.phase("proving");
  d.event("key.proved", github.rotateProvedEvent(ROLE_NAME[role], done.slug), { role, app: target.id, slug: done.slug });
  // From here the op can't be cancelled.
  if (d.live && !d.live()) throw new Ended(github.rotateEnded);
  d.phase("switching");
  await d.confirmSwitching?.();
  const why = promoteKey(d.keys.dir, role, target.id);
  if (why) return (d.say(github.rotateNotSwitched(why, role)), 1);
  writeBoxKeys(d, role === "runner" ? { runnerApp: { appId: target.id, app: done.slug } } : { sources: [sourceSettings(target.id, done.slug, w)] });
  const file = readPendingFile(d);
  delete file.apps[role];
  writePendingFile(d, file);
  d.event("key.switched", github.rotateSwitchedEvent(cap(ROLE_NAME[role]), done.slug, kept.appId), { role, app: target.id, slug: done.slug, from: kept.appId });
  d.say(github.rotateSwitched(ROLE_NAME[role], done.slug));
  d.phase("retiring");
  return retire(d, role, { appId: kept.appId, slug: kept.slug ?? github.rotateOldSlugFallback(kept.appId) }, oldPem);
}

export const RETIRE_TRIES = 5;
// The old key is deleted only once the old App is proved gone: no installation listed, or its key no
// longer taken. Otherwise the key is kept, so the next try can still uninstall with it.
async function retire(d: RotateDeps, role: AppRole, old: { appId: number; slug: string }, pem: string): Promise<number> {
  const app = clientFor(d, old.appId, pem);
  let gone = false;
  for (let i = 0; i < RETIRE_TRIES && !gone; i++) {
    if (i) await d.sys.sleep(15_000 * i);
    await uninstallAll(app).catch(() => false);
    gone = await provedGone(app);
  }
  const own = { owner: d.rootUid ?? 0, ...(d.chown ? { chown: d.chown } : {}) };
  addRetired(d.retiredFile, { role, appId: old.appId, slug: old.slug, at: d.sys.now(), uninstalled: gone }, own);
  if (!gone) {
    d.event("key.retired", github.rotateRetiredNotProvedEvent(ROLE_NAME[role], old.appId), { role, app: old.appId, uninstalled: false });
    d.say(github.rotateSwitchedNotFinished(old.slug, `${appPage(d.cfg.org, old.slug)}/installations`, role, deleteLine(d.cfg.org, old.slug)));
    return 1;
  }
  dropKey(d.keys.dir, role, old.appId);
  d.event("key.retired", github.rotateRetiredEvent(ROLE_NAME[role], old.appId), { role, app: old.appId, uninstalled: true });
  d.say(github.rotateOldUninstalled(old.slug, deleteLine(d.cfg.org, old.slug)));
  return 0;
}

async function provedGone(app: ReturnType<typeof clientFor>): Promise<boolean> {
  const r = await app.installations().catch(() => undefined);
  if (!r) return false;
  if (r.status === 401 || r.status === 404) return true;
  if (!r.ok) return false;
  const list = installationsOf(await bodyOf(r));
  return list !== undefined && list.length === 0;
}

async function finishRetired(d: RotateDeps, role: AppRole): Promise<number | undefined> {
  const left = readRetired(d.retiredFile, d.rootUid ?? 0).find((r) => r.role === role && r.uninstalled === false);
  if (!left) return undefined;
  const pem = heldKey(d, role, left.appId);
  if (!pem) {
    d.say(github.rotateLeftNoKey(left.slug, `${appPage(d.cfg.org, left.slug)}/installations`, deleteLine(d.cfg.org, left.slug)));
    return 1;
  }
  d.phase("retiring");
  return retire(d, role, left, pem);
}

// GitHub can't tell the box when an App is deleted (a private App's page is 404 to the box either
// way), so each is listed for RETIRED_DAYS. uninstalled false fails its row with no expiry.
export type Retired = { role: AppRole; appId: number; slug: string; at: number; uninstalled?: boolean };
export const RETIRED_MAX = 20;
export const RETIRED_DAYS = 30;
const SLUG = /^[a-z0-9][a-z0-9-]{0,33}$/;
const retiredOk = (v: unknown): v is Retired => isObj(v) && (v.role === "runner" || v.role === "source") && Number.isSafeInteger(v.appId) && (v.appId as number) > 0 && typeof v.slug === "string" && SLUG.test(v.slug) && Number.isSafeInteger(v.at) && (v.uninstalled === undefined || typeof v.uninstalled === "boolean");

export function readRetired(path: string, rootUid = 0): Retired[] {
  const r = readOwnedJson(path, { owner: rootUid, max: 16 * 1024 }, (v) => (isObj(v) && v.v === 1 && Array.isArray(v.apps) ? (v.apps.filter(retiredOk) as Retired[]) : "not a retired list"));
  return r.kind === "ok" ? r.value : [];
}
export function addRetired(path: string, r: Retired, w: Omit<WriteRules, "mode">): void {
  const apps = [...readRetired(path, w.owner).filter((x) => x.appId !== r.appId), r].slice(-RETIRED_MAX);
  writeOwnedText(path, `${JSON.stringify({ v: 1, apps })}\n`, { ...w, mode: 0o644 });
}
export const retiredPath = (stateDir: string) => join(stateDir, "retired.json");

// The controller signs only its state's hash into key rotate. A code is taken only with a state whose
// hash matches, in constant time, while the op is making its App, once per op.
export const KEY_CODE = "key-code";
const OP_ID = /^op_[0-9A-HJKMNP-TV-Z]{26}$/;
const CODE_RE = /^[A-Za-z0-9_-]{1,100}$/;
export const HEX64 = /^[0-9a-f]{64}$/;
export const stateHash = (state: string) => createHash("sha256").update(state).digest("hex");
export type KeyCodeInbox = { v: 1; op: string; code: string };
export const keyCodePath = (stateDir: string) => join(stateDir, "key-code.json");

export function keyCodeProblem(body: Record<string, unknown>): string | undefined {
  if (Object.keys(body).sort().join(",") !== "code,op,state") return github.keyCodeShape;
  if (typeof body.op !== "string" || !OP_ID.test(body.op)) return github.keyCodeNamesOp;
  if (typeof body.state !== "string" || !HEX64.test(body.state)) return github.keyCodeNeedsState;
  return typeof body.code === "string" && CODE_RE.test(body.code) ? undefined : github.keyCodeOneCode;
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const appTypes: readonly string[] = [ROTATE.runner, ROTATE.source];

export function takeKeyCode(running: readonly Pick<Op, "id" | "type" | "state" | "phase" | "params">[], inbox: KeyCodeInbox | undefined, req: { op: string; state: string; code: string }): { inbox: KeyCodeInbox } | { why: string } {
  const op = running.find((o) => appTypes.includes(o.type) && o.state === "running" && o.id === req.op);
  if (!op) return { why: github.keyCodeNoRotation };
  if (op.params.from !== "controller" || typeof op.params.stateHash !== "string" || !HEX64.test(op.params.stateHash)) return { why: github.keyCodeAtBox };
  if (op.phase !== "making") return { why: github.keyCodeNotMaking };
  if (!same(stateHash(req.state), op.params.stateHash)) return { why: github.keyCodeWrongState };
  if (inbox && inbox.op === op.id) return { why: github.keyCodeTookAlready };
  return { inbox: { v: 1, op: op.id, code: req.code } };
}

export function readKeyCode(path: string, rootUid = 0): KeyCodeInbox | undefined {
  const r = readOwnedJson(path, { owner: rootUid, max: 4096 }, (v) => (isObj(v) && v.v === 1 && typeof v.op === "string" && typeof v.code === "string" && CODE_RE.test(v.code) ? (v as unknown as KeyCodeInbox) : "not a key code"));
  return r.kind === "ok" ? r.value : undefined;
}

export const KEY_CODE_HANDLER: UnsignedHandler = {
  kind: KEY_CODE,
  check: keyCodeProblem,
  async apply(c, r) {
    const path = keyCodePath(c.state.dir);
    const t = takeKeyCode(listOps({ dir: c.state.ops, owner: c.rootUid }).ops, readKeyCode(path, c.rootUid), r.body as { op: string; state: string; code: string });
    if ("why" in t) return { ok: false, said: t.why, code: "denied" };
    writeOwnedText(path, `${JSON.stringify(t.inbox)}\n`, { mode: 0o600, owner: c.rootUid, ...(c.chown ? { chown: c.chown } : {}) });
    return { ok: true, said: github.keyCodeTaken };
  },
};

export function keyCodeWaiter(d: { sys: Pick<FlowDeps["sys"], "now" | "sleep">; rootUid?: number; live?(): boolean }, path: string, op: string, untilMs: number) {
  return async (): Promise<CodeGot> => {
    for (;;) {
      const c = readKeyCode(path, d.rootUid ?? 0);
      if (c && c.op === op) return { code: c.code };
      if (d.sys.now() >= untilMs || (d.live && !d.live())) return { stop: github.keyCodeNoAppInTime };
      await d.sys.sleep(1000);
    }
  };
}

export function appOpRunning(ops: Pick<OpFolder, "dir" | "owner">): Op | undefined {
  return listOps(ops).ops.find((o) => o.state === "running" && (o.type === "connect" || appTypes.includes(o.type)));
}
