// Workspaces: an agent asks, a person approves, the agent works in a pool account (workspace/model.ts). Approve, pause, resume and end come signed; workspace clear is an admin's at the box.
import type { BoxCtx, CommandSpec, Outcome } from "../command.ts";
import { EXIT } from "../command.ts";
import { overSsh } from "../cmdkit.ts";
import { CLAIM, PROOF, REQUEST_PROOF } from "../workspace/claim.ts";
import { AGENT, cleanWords, isSize, isState, NAME, PERSON } from "../workspace/model.ts";
import { parseAct } from "../workspace/screenact.ts";
import { cli, workspaces, workspaces as workspacesText } from "../copy/index.ts";

const ID = (v: string) => NAME.test(v);
const words = (v: string) => cleanWords(v) === v.replace(/\s+/g, " ").trim() && cleanWords(v) !== undefined;
const run = (name: "requestRun" | "listRun" | "statusRun" | "waitRun" | "progressRun" | "endRun" | "denyRun" | "connectRun") => async (c: BoxCtx) => (await import("../workspace/cmd.ts"))[name](c);

const signedOnly = (verb: string) => async (c: BoxCtx): Promise<Outcome> => {
  const line = workspaces.workspaceNeedsSignature(verb);
  c.say(line);
  return { exit: EXIT.failed, error: { code: "denied", message: line, fix: null, who: null } };
};

export const commands: CommandSpec[] = [
  {
    path: ["workspace", "request"],
    summary: cli.summaryWorkspaceRequest,
    who: ["agent", "owner"],
    flags: ["json", "signed"],
        // An agent's runs unsigned; the person's own Whole only signed (handlers/workspace.ts ownRequest).
    unsigned: true,
    options: [
      { name: "--as", value: workspacesText.valueAgent, check: (v) => AGENT.test(v) },
      { name: "--size", value: workspacesText.valueSize, check: isSize },
      { name: "--why", value: workspacesText.valueText, check: words },
      { name: "--claim", value: workspacesText.valueKey, check: (v) => CLAIM.test(v) },
      { name: "--proof", value: workspacesText.valueProof, check: (v) => REQUEST_PROOF.test(v) },
      { name: "--user", value: workspacesText.valueAccount, check: (v) => PERSON.test(v) },
      { name: "--screen" },
    ],
    check: (p) =>
      p.opts.why === undefined
        ? workspaces.requestNeedsWhy
        : p.opts.as === undefined && p.opts.screen !== undefined
          ? workspaces.requestScreenNeedsAs
        : p.opts.as === undefined
          ? p.opts.size !== "whole" || p.opts.claim !== undefined || p.opts.proof !== undefined
            ? workspaces.requestNeedsAs
            : undefined
          : p.opts.user !== undefined
            ? workspaces.requestUserNeedsOwn
            : undefined,
    shell: true,
    run: run("requestRun"),
  },
  {
    path: ["workspace", "list"],
    summary: cli.summaryWorkspaceList,
    who: ["anyone"],
    flags: ["json", "watch"],
    options: [{ name: "--state", value: workspacesText.valueState, check: isState }],
    check: (p) => (p.flags.json && p.flags.watch ? workspaces.listWatchText : undefined),
    shell: true,
    run: run("listRun"),
  },
  {
    path: ["workspace", "status"],
    summary: cli.summaryWorkspaceStatus,
    who: ["anyone"],
    flags: ["json", "watch"],
    args: { name: workspacesText.valueId, min: 1, max: 1, check: ID },
    check: (p) => (p.flags.json && p.flags.watch ? workspaces.listWatchText : undefined),
    shell: true,
    run: run("statusRun"),
  },
  {
    path: ["workspace", "wait"],
    summary: cli.summaryWorkspaceWait,
    who: ["agent"],
    flags: ["json", "timeout"],
    args: { name: workspacesText.valueId, min: 1, max: 1, check: ID },
    options: [{ name: "--for", value: workspacesText.valueState, check: (v) => v === "ready" || v === "ended" || v === "paused" }],
    shell: true,
    run: run("waitRun"),
  },
  {
    path: ["workspace", "connect"],
    summary: cli.summaryWorkspaceConnect,
    who: ["agent", "owner"],
    flags: ["json"],
    args: { name: workspacesText.valueId, min: 1, max: 1, check: ID },
    options: [{ name: "--proof", value: workspacesText.valueProof, check: (v) => PROOF.test(v) }, { name: "--screen" }],
    shell: true,
    run: run("connectRun"),
  },
  {
    path: ["workspace", "screen"],
    summary: cli.summaryWorkspaceScreen,
    who: ["agent"],
    flags: ["json"],
    args: { name: workspaces.screenArgs, min: 2, max: 4 },
    options: [{ name: "--double" }],
    check: (p) => (!ID(p.args[0] ?? "") ? workspaces.idFirstWord : (parseAct(p.args.slice(1), p.opts.double === true) as { why?: string }).why),
    shell: true,
    run: async (c: BoxCtx): Promise<Outcome> => {
      const line = workspaces.screenOnController;
      c.say(line);
      return { exit: EXIT.usage, error: { code: "usage", message: line, fix: null, who: null } };
    },
  },
  {
    path: ["workspace", "progress"],
    summary: cli.summaryWorkspaceProgress,
    who: ["agent"],
    flags: ["json"],
    args: { name: workspaces.sayArgs, min: 2, max: 2 },
    options: [
      { name: "--step", value: "N/M", check: (v) => /^(0|[1-9]\d{0,9})\/[1-9]\d{0,9}$/.test(v) && Number(v.split("/")[0]) <= Number(v.split("/")[1]) },
      { name: "--saved" },
      { name: "--downsized" },
      { name: "--can-pause" },
      { name: "--busy" },
      { name: "--proof", value: workspacesText.valueProof, check: (v) => PROOF.test(v) },
    ],
    check: (p) => (!ID(p.args[0] ?? "") ? workspaces.idFirstWord : !words(p.args[1] ?? "") ? workspaces.sayWordsFormat : p.opts.downsized && !p.opts.saved ? workspaces.sayDownsizedNeedsSaved : p.opts["can-pause"] && p.opts.busy ? workspaces.sayCanPauseBusy : undefined),
    shell: true,
    run: run("progressRun"),
  },
  {
    path: ["workspace", "end"],
    summary: cli.summaryWorkspaceEnd,
    who: ["agent", "owner"],
    flags: ["json", "force", "signed"],
    args: { name: workspacesText.valueId, min: 1, max: 1, check: ID },
    options: [{ name: "--proof", value: workspacesText.valueProof, check: (v) => PROOF.test(v) }],
    shell: true,
    unsigned: true,
    run: run("endRun"),
  },
  {
    path: ["workspace", "approve"],
    summary: cli.summaryWorkspaceApprove,
    who: ["owner"],
    flags: ["json", "signed"],
    args: { name: workspacesText.valueId, min: 1, max: 1, check: ID },
    options: [{ name: "--size", value: workspacesText.valueSize, check: isSize }, { name: "--screen" }],
    shell: true,
    run: signedOnly("approve"),
  },
  {
    path: ["workspace", "deny"],
    summary: cli.summaryWorkspaceDeny,
    who: ["owner"],
    flags: ["json"],
    args: { name: workspacesText.valueId, min: 1, max: 1, check: ID },
    options: [{ name: "--reason", value: workspacesText.valueText, check: words }],
    shell: true,
    run: run("denyRun"),
  },
  {
    path: ["workspace", "pause"],
    summary: cli.summaryWorkspacePause,
    who: ["owner"],
    flags: ["json", "signed", "yes"],
    args: { name: workspacesText.valueId, min: 1, max: 1, check: ID },
    options: [
      { name: "--to", value: workspacesText.valueSize, check: (v) => v === "light" },
      { name: "--now" },
    ],
    check: (p) => (p.opts.to !== undefined && p.opts.now !== undefined ? workspaces.windDownToNow : undefined),
    shell: true,
    run: signedOnly("pause"),
  },
  {
    path: ["workspace", "resume"],
    summary: cli.summaryWorkspaceResume,
    who: ["owner"],
    flags: ["json", "signed"],
    args: { name: workspacesText.valueId, min: 1, max: 1, check: ID },
    shell: true,
    run: signedOnly("resume"),
  },
  {
    path: ["workspace", "clear"],
    summary: cli.summaryWorkspaceClear,
    who: ["admin", "owner"],
    flags: ["signed", "yes", "json"],
    args: { name: workspacesText.valueAgent, min: 1, max: 1, check: (v) => AGENT.test(v) },
        // Signed, it comes through the agent shell; unsigned, an admin runs it through sudo (cli.ts), nobody else.
    shell: true,
    typed: true,
    did: workspaces.clearDid,
    async run(c) {
      if (c.uid !== 0) {
        c.say(workspaces.clearNeedsAdmin);
        return 1;
      }
      const { lchownSync } = await import("node:fs");
      const { clear } = await import("../workspace/clear.ts");
      if (await overSsh(c)) {
        c.say(workspaces.clearNeedsBox);
        return 1;
      }
      return clear({ sys: c.ops.sys, say: c.say, ask: c.ask, chown: (path, u, g) => lchownSync(path, u, g), state: c.p.workspaces, poolRecord: c.p.poolRecord, usersDir: "/Users" }, c.args[0]!);
    },
  },
];
