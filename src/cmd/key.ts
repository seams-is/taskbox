// taskbox key list, rotate, trust approver and reset approver (keycmd.ts). rotate comes signed or runs as an admin through sudo.
import { github } from "../copy/index.ts";
import type { CommandSpec } from "../command.ts";

const WHICH = (v: string) => v === "runner" || v === "source" || v === "approver" || v === "tailscale";

export const commands: CommandSpec[] = [
  {
    path: ["key", "list"],
    summary: github.helpKeyList,
    who: ["anyone"],
    flags: ["json"],
    shell: true,
    run: async (c) => (await import("../keycmd.ts")).keyList(c),
  },
  {
    path: ["key", "rotate"],
    summary: github.helpKeyRotate,
    who: ["owner", "admin"],
    flags: ["json", "timeout", "detach", "signed"],
    args: { name: "WHICH", min: 1, max: 1, check: WHICH },
    options: [
      { name: "--state", value: "HASH", check: (v) => /^[0-9a-f]{64}$/.test(v) },
      { name: "--seal", value: "KEY", check: (v) => /^[A-Za-z0-9_-]{43}$/.test(v) },
      { name: "--new", value: "KEY", check: (v) => /^[A-Za-z0-9+/]{100,400}={0,2}$/.test(v) },
    ],
    shell: true,
    run: async (c) => (await import("../keycmd.ts")).keyRotate(c),
  },
  {
    path: ["key", "add"],
    summary: github.helpKeyAdd,
    who: ["owner"],
    flags: ["json", "signed"],
    args: { name: "WHICH", min: 1, max: 1, check: (v) => v === "approver" },
    options: [{ name: "--new", value: "KEY", check: (v) => /^[A-Za-z0-9+/]{100,400}={0,2}$/.test(v) }],
    shell: true,
    run: async (c) => (await import("../keycmd.ts")).keyAddHere(c),
  },
  {
    path: ["key", "offer"],
    summary: github.helpKeyOffer,
    who: ["anyone"],
    flags: ["json"],
    args: { name: "WHICH", min: 1, max: 1, check: (v) => v === "approver" },
    options: [{ name: "--key", value: "KEY", check: (v) => /^[A-Za-z0-9+/]{100,400}={0,2}$/.test(v) }],
    shell: true,
    internal: true,
    run: async (c) => (await import("../keycmd.ts")).keyOffer(c),
  },
  {
    path: ["key", "code"],
    summary: github.helpKeyCode,
    who: ["anyone"],
    flags: ["json"],
    args: { name: "OP", min: 1, max: 1, check: (v) => /^op_[0-9A-HJKMNP-TV-Z]{26}$/.test(v) },
    options: [
      { name: "--state", value: "STATE", check: (v) => /^[0-9a-f]{64}$/.test(v) },
      { name: "--code", value: "CODE", check: (v) => /^[A-Za-z0-9_-]{1,100}$/.test(v) },
    ],
    shell: true,
    internal: true,
    run: async (c) => (await import("../keycmd.ts")).keyCode(c),
  },
  {
    path: ["key", "trust", "approver"],
    summary: github.helpKeyTrustApprover,
    who: ["admin"],
    flags: ["json", "yes"],
    root: true,
    typed: true,
    run: async (c) => (await import("../keycmd.ts")).keyTrust(c),
  },
  {
    path: ["key", "trust", "release"],
    summary: github.helpKeyTrustRelease,
    who: ["admin"],
    flags: ["json", "yes"],
    args: { name: "FILE", min: 1, max: 1, check: (v) => /^\/[\x21-\x7e]{1,255}$/.test(v) && !v.includes("..") },
    root: true,
    typed: true,
    run: async (c) => (await import("../keycmd.ts")).keyTrustRelease(c),
  },
  {
    path: ["key", "reset", "approver"],
    summary: github.helpKeyResetApprover,
    who: ["admin"],
    flags: ["json", "yes"],
    root: true,
    typed: true,
    run: async (c) => (await import("../keycmd.ts")).keyReset(c),
  },
];
