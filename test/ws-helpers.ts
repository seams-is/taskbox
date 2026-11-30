// Workspaces in tests: a fixed clock, the rules a 32 GB box gets, and states made by the model's own
// steps, so every state a test starts from is one the model can reach.
import { approve, assign, emptyState, ready, request, type Result, type Rules, start, type WsState } from "../src/workspace/model.ts";
import type { RunResult } from "../src/sys.ts";
import { type ClaimAction, makeClaim, proofWord, signProof, signRequest } from "../src/workspace/claim.ts";
import { keyPair, sshsig } from "./sshsig.ts";
import { lasting } from "./tmpclean.ts";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { writeRecord } from "../src/accounts.ts";
import { type Config, paths } from "../src/config.ts";
import { trustFirst, updateApprovers } from "../src/core/approvers.ts";
import { ask, type AskDeps, nonceOf } from "../src/core/asker.ts";
import { readEvents } from "../src/core/events.ts";
import { rootStateOf } from "../src/core/paths.ts";
import { CONTROL_NS, signedWord, statementFor, statementText, type Args } from "../src/core/statement.ts";
import { handlersFor } from "../src/handlers/workspace.ts";
import { requestsJob } from "../src/passes/requests.ts";
import { writePoolRecord } from "../src/pin.ts";
import { readStateFile } from "../src/workspace/read.ts";
import { writeStateFile } from "../src/workspace/write.ts";
import { FakeSys } from "./fake.ts";
import { CFG, tempRoot, testBox } from "./helpers.ts";

export const T = 1_800_000_000_000;
export const INSTALL_ID = "0123456789abcdef0123456789abcdef";
export const BOOT1 = "11111111-2222-3333-4444-555555555555";
export const BOOT2 = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
export const POOL = ["taskbox-ws1", "taskbox-ws2"];
export const OWNER = "owner (signed, key SHA256:abc)";
export const MIN = 60_000;
export const HOUR = 3_600_000;
export const N = (i: number) => i.toString(16).padStart(32, "0");

// The rules of a box with a 22.4 GB VM budget and 10 CPUs, and the default settings.
export const RULES: Rules = {
  requestMs: 24 * HOUR,
  maxRequests: 20,
  progressMs: 10 * MIN,
  quietMs: 60 * MIN,
  saveMs: 20 * MIN,
  approvalMs: 24 * HOUR,
  keepMs: 30 * 24 * HOUR,
  sizes: { light: { memoryMB: 8192, cpus: 2, maxAtOnce: 2 }, heavy: { memoryMB: 18432, cpus: 6, maxAtOnce: 1 }, whole: { memoryMB: 22360, cpus: 10, maxAtOnce: 1 } },
  budget: { memoryMB: 22360, cpus: 10 },
};

export function ok(r: Result): WsState {
  if (!r.ok) throw new Error(r.why);
  return r.state;
}

// The model's own steps, in order: a request, an approval, an account and a start, and ready.
export function asked(s: WsState, agent = "nova", size: "light" | "heavy" | "whole" = "whole", now = T): WsState {
  return ok(request(s, { agent, size, why: "Render the launch video" }, RULES, now));
}
export function approved(s: WsState, name: string, size: "light" | "heavy" | "whole", now = T, pool = POOL): WsState {
  return ok(approve(s, { name, size, by: OWNER, pool }, RULES, now));
}
export function started(s: WsState, now = T): WsState {
  return start(assign(s, POOL, now).state, RULES, now).state;
}
export function readyIn(s: WsState, name: string, now = T, boot = BOOT1): WsState {
  return ok(ready(s, name, boot, now));
}
// nova-1 ready in taskbox-ws1, at the size given.
export function readyState(size: "light" | "heavy" | "whole" = "whole", now = T): WsState {
  return readyIn(started(approved(asked(emptyState(), "nova", size, now), "nova-1", size, now), now), "nova-1", now);
}

// An approver key made in memory, and a signer of any text in a namespace (taskbox-control by default).
export function approver() {
  const k = keyPair();
  return { k, key: k.key, sign: (text: string, o: { namespace?: string; flags?: number; blobNamespace?: string } = {}) => sshsig(k, new TextEncoder().encode(text), { namespace: o.namespace ?? "taskbox-control", flags: o.flags, blobNamespace: o.blobNamespace }) };
}

export async function realKeygen(cmd: string, args: string[], opts: { stdin?: string | Uint8Array; timeoutMs?: number } = {}): Promise<RunResult> {
  if (cmd !== "/usr/bin/ssh-keygen" || args[0] !== "-Y" || args[1] !== "verify") throw new Error("only ssh-keygen -Y verify runs in tests");
  const p = Bun.spawn([cmd, ...args], { env: { PATH: "/usr/bin:/bin" }, stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => p.kill(9), opts.timeoutMs ?? 10_000);
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { code, stdout, stderr };
}

// One folder for every check in a test run; each check makes and removes its own inside it.
let tmp: string | undefined;
export const verifyDeps = () => ({ run: realKeygen, tmp: (tmp ??= lasting("ws-verify-")) });

// An armoured signature with its flags byte set to flags, as an attacker would edit it: the byte
// sits in the last 5 bytes of the blob, before the counter.
export function withFlags(armoured: string, flags: number): string {
  const b64 = /-----BEGIN SSH SIGNATURE-----\n([\s\S]+)-----END SSH SIGNATURE-----/.exec(armoured)![1]!.replace(/\n/g, "");
  const b = Buffer.from(b64, "base64");
  b[b.length - 5] = flags;
  return `-----BEGIN SSH SIGNATURE-----\n${b.toString("base64").match(/.{1,70}/g)!.join("\n")}\n-----END SSH SIGNATURE-----\n`;
}

// What the fence's clearing of a closed pool account asks a box where that account runs nothing:
// launchd has no domain of its to boot out, and it has no crontab (src/workspace/fence.ts). taskbox
// ignores both answers.
export function poolQuiet(sys: { fallbacks: ((cmd: string, args: string[]) => RunResult | undefined)[] }): void {
  sys.fallbacks.push((cmd, args) => {
    if (cmd === "/bin/launchctl" && args[0] === "bootout" && /^(gui|user)\/\d+$/.test(args[1] ?? "")) return { code: 3, stdout: "", stderr: "Boot-out failed: 3: No such process\n" };
    if (cmd === "/usr/bin/crontab" && args[0] === "-u" && args[2] === "-r") return { code: 1, stdout: "", stderr: `crontab: no crontab for ${args[1]}\n` };
    // The screens' keep (screenkey.ts): Screen Sharing's list as macOS leaves it, and no password.
    if (cmd === "/usr/bin/dscl" && args.join(" ") === ". -read /Groups/com.apple.access_screensharing GroupMembership NestedGroups") return { code: 0, stdout: "NestedGroups: ABCDEFAB-CDEF-ABCD-EFAB-CDEF00000050\n", stderr: "" };
    if (cmd === "/usr/bin/dscl" && args[1] === "-read" && /^\/Users\//.test(args[2] ?? "") && (args[3] === "AuthenticationAuthority" || args[3] === "ShadowHashData")) return { code: 0, stdout: `No such key: ${args[3]}\n`, stderr: "" };
    return undefined;
  });
}

export { emptyState };

// An agent's request as the requesting side sends it: its claim key (the one given, else one per
// agent, kept for the test) and a proof by it over the box's claims nonce. The agent's later steps
// sign with the same key: claimProof gives the proof for one.
export type ClaimKey = { pub: string; pem: string };
export function claimKeys() {
  const keys = new Map<string, ClaimKey>();
  let n = 0;
  const keyOf = (agent: string) => keys.get(agent) ?? (keys.set(agent, makeClaim()), keys.get(agent)!);
  return {
    keyOf,
    async request(nonce: () => Promise<string>, body: Record<string, unknown>, at: number): Promise<Record<string, unknown>> {
      if (body.proof !== undefined || typeof body.agent !== "string") return body;
      const { claimKey, ...rest } = body as { claimKey?: ClaimKey };
      const k = claimKey ?? keyOf(body.agent);
      return { ...rest, claim: k.pub, proof: signRequest(k.pem, body.agent, String(body.size), await nonce(), at) };
    },
    proof(action: ClaimAction, name: string, at: number, k?: ClaimKey): string {
      return proofWord(signProof((k ?? keyOf(name.slice(0, name.lastIndexOf("-")))).pem, action, name, at + ++n, at));
    },
  };
}

// A box with workspaces on, whose agent spool the real dispatcher answers: the guard's requests
// pass runs whenever the asker waits. send is the agent's unsigned step (a request carries its claim
// key; progress, end and connect a proof by it unless the body names its own); signed is the
// owner's statement for a step, signed with the real ssh-keygen and the subject's nonce.
export const WSCFG: Config = { ...CFG, accounts: { ...CFG.accounts, workspaces: { pool: "taskbox-ws", size: 2 } } };
export async function spoolBox(o: { pin?: boolean; pool?: boolean; cfg?: Config; responders?: FakeSys["responders"] } = {}) {
  const me = process.getuid!();
  const owner = keyPair();
  const root = tempRoot();
  const p = paths(root, testBox());
  const s = rootStateOf(p);
  mkdirSync(s.dir, { recursive: true, mode: 0o755 });
  chmodSync(s.dir, 0o755);
  writeRecord({ chown: () => {}, rootUid: me }, p.accountsRecord, { made: { "taskbox-agent": { role: "agent", uid: me } } });
  writeFileSync(p.installId, `${INSTALL_ID}\n`, { mode: 0o444 });
  if (o.pin !== false) await updateApprovers(s.approvers, { rootUid: me }, (a) => trustFirst(a, owner.key, T, "screen"));
  if (o.pool !== false) writePoolRecord({ chown: () => {}, rootUid: me }, p.poolRecord, { made: { "taskbox-ws1": { uid: 471 }, "taskbox-ws2": { uid: 472 } }, groups: { "taskbox-ws1": { gid: 471 }, "taskbox-ws2": { gid: 472 } } });
  const sys = new FakeSys();
  sys.clock = T;
  sys.responders.push((cmd, args) => (cmd === "/usr/bin/id" && args.join(" ") === "-u taskbox-agent" ? { code: 0, stdout: `${me}\n`, stderr: "" } : undefined));
  sys.responders.push(...(o.responders ?? []));
  const handlers = handlersFor({ state: p.workspaces, rootUid: me });
  const job = requestsJob({ c: { sys, cfg: o.cfg ?? WSCFG, p, log: { write: () => {} }, writer: true, rootUid: me }, handlers, verify: verifyDeps(), chown: () => {} });
  await job();
  const d: AskDeps = { spool: s.agentSpool, outcomes: s.outcomes("agent"), nonces: s.nonces, uid: me, rootUid: me, clock: sys, sleep: () => job(), polls: 3 };
  const state = (): WsState => {
    const r = readStateFile(p.workspaces, me);
    if (r.kind !== "ok") throw new Error(`state: ${r.kind}`);
    return r.state;
  };
  const put = (st: WsState) => writeStateFile({ rootUid: me }, p.workspaces, st);
  const events = () => readEvents([{ dir: s.events, owner: me, writer: "guard" }]).events;
  const claims = claimKeys();
  const nonce = async (subject: string) => ((await nonceOf(d, subject)) as { ok: true; nonce: string }).nonce;
  const send = async (kind: string, body0: Record<string, unknown>) => {
    let body = kind === "workspace-request" ? await claims.request(() => nonce("claims"), body0, sys.clock) : body0;
    const action = ({ "workspace-progress": "progress", "workspace-end": "end", "workspace-connect": "connect" } as const)[kind];
    if (action && !("proof" in body) && typeof body.name === "string" && typeof body.agent === "string") body = { ...body, proof: claims.proof(action, body.name, sys.clock, claims.keyOf(body.agent)) };
    const r = await ask(d, kind, body);
    if ("no" in r || !r.outcome) throw new Error(`no outcome: ${JSON.stringify(r)}`);
    return Object.assign({ id: r.id }, r.outcome);
  };
  const word = async (action: string, args: Args, w: { subject?: string; key?: ReturnType<typeof keyPair>; nonce?: string } = {}) => {
    const subject = w.subject ?? (args.words as string[])[0]!;
    const st = statementFor({ box: INSTALL_ID, action, args, subject, nonce: w.nonce ?? (await nonce(subject)), now: sys.clock });
    return signedWord(st, sshsig(w.key ?? owner, new TextEncoder().encode(statementText(st)), { namespace: CONTROL_NS }));
  };
  const signed = async (action: string, args: Args, w: { subject?: string; key?: ReturnType<typeof keyPair>; nonce?: string } = {}) => send("signed", { word: await word(action, args, w), action, args });
  // The guard's own steps between requests: an account, a start and ready, as its pass makes them.
  const toReady = (name: string) => put({ ...ok(ready(start(assign(state(), POOL, sys.clock).state, RULES, sys.clock).state, name, BOOT1, sys.clock)), boot: BOOT1, beat: sys.clock });
  return { root, p, sys, d, owner, state, put, events, claims, nonce, send, word, signed, toReady };
}

// ifconfig on a box with a LAN, a public prefix, a vmnet bridge and Tailscale.
export const IFCONFIG = `lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384
\toptions=1203<RXCSUM,TXCSUM,TXSTATUS,SW_TIMESTAMP>
\tinet 127.0.0.1 netmask 0xff000000
\tinet6 ::1 prefixlen 128
\tinet6 fe80::1%lo0 prefixlen 64 scopeid 0x1
en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tether aa:bb:cc:dd:ee:ff
\tinet6 fe80::1c2b:3d4e:5f60:7182%en0 prefixlen 64 secured scopeid 0x6
\tinet 192.168.1.20 netmask 0xffffff00 broadcast 192.168.1.255
\tinet6 2001:db8:1:0:aa:bb:cc:dd prefixlen 64 autoconf secured
\tinet6 fd12:3456:789a::5 prefixlen 64 autoconf secured
en1: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tinet 203.0.113.9 netmask 0xffffff00 broadcast 203.0.113.255
bridge0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tinet 169.254.5.5 netmask 0xffff0000
bridge100: flags=8a63<UP,BROADCAST,SMART,RUNNING,ALLMULTI,SIMPLEX,MULTICAST> mtu 1500
\tinet 192.168.64.1 netmask 0xffffff00 broadcast 192.168.64.255
\tinet6 fe80::f0:1%bridge100 prefixlen 64 scopeid 0x10
\tinet6 fd9b:1::1 prefixlen 64
utun4: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1280
\tinet 100.101.102.103 --> 100.101.102.103 netmask 0xffffffff
\tinet6 fd7a:115c:a1e0::1234 prefixlen 48
`;
