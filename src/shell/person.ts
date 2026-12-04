// A person's proof: Touch ID at a Mac, as a signature by that Mac's person key (keys.ts) over what the person
// said yes to. Taskbox.app makes it (app/Sources/Actions.swift); the box that acts checks it here. The caller's
// word that a person was there counts for nothing: approve, deny, confirm-code, set-up-again and remove each
// need this proof, from the Mac the request comes from, about this box, this action and this item, made just now.
import type { Command } from "../engine/index.ts";
import { SKEW_MS } from "../engine/index.ts";
import { signsInProcess } from "./sshsig.ts";

export const PERSON_NS = "taskbox-person";
export const PERSON_ACTIONS = ["approve", "deny", "confirm-code", "set-up-again", "remove"] as const;
export type PersonAction = (typeof PERSON_ACTIONS)[number];

export interface Proof {
  mac: string; // the Mac the person was at, whose person key signed
  on: string; // the box it acts on
  action: PersonAction;
  id: string; // the item (approve, deny), the peer (confirm-code), or the box (set-up-again, remove)
  at: number;
  sig: string; // armoured SSH signature of text(proof), under taskbox-person, with the user-present flag
}

// The bytes signed: one field a line. Every field is a name, an id or a number, none of which holds a newline.
export const proofText = (p: Omit<Proof, "sig">): string => `taskbox-person v1\n${p.mac}\n${p.on}\n${p.action}\n${p.id}\n${p.at}\n`;

export const needsPerson = (c: { type: string }): c is { type: PersonAction } => (PERSON_ACTIONS as readonly string[]).includes(c.type);

// What a command's proof must name as its id.
export function proofId(c: Command, box: string): string | undefined {
  switch (c.type) {
    case "approve":
    case "deny":
      return c.id;
    case "confirm-code":
      return c.peer;
    case "set-up-again":
    case "remove":
      return box;
    default:
      return undefined;
  }
}

// Why proof doesn't show a person at mac said yes to command c on box, or undefined when it does.
export function proofProblem(c: Command, proof: unknown, o: { box: string; mac: string; key: string | undefined; now: number }): string | undefined {
  const verb = { approve: "Approving", deny: "Denying", "confirm-code": "Confirming a pairing", "set-up-again": "Setting up again", remove: "Removing taskbox" }[c.type as PersonAction];
  if (!o.key) return `${verb} needs Touch ID at ${o.mac}, which has no Touch ID key: do it from a Mac with Touch ID, in Taskbox's menu.`;
  const p = proof as Partial<Proof> | undefined;
  if (!p || typeof p !== "object" || typeof p.sig !== "string" || typeof p.at !== "number") return `${verb} needs Touch ID: use Taskbox's menu on ${o.mac}.`;
  if (p.mac !== o.mac || p.on !== o.box || p.action !== c.type || p.id !== proofId(c, o.box)) return `the Touch ID proof is for something else, so ${c.type} wasn't done`;
  if (Math.abs(o.now - p.at) > SKEW_MS) return "the Touch ID proof is more than 5 min old or ahead: check both Macs' clocks, then try again";
  return signsInProcess(o.key, proofText(p as Proof), p.sig, PERSON_NS, true) ? undefined : `the Touch ID proof doesn't check against ${o.mac}'s person key, so ${c.type} wasn't done`;
}
