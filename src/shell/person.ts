// A person's proof: Touch ID or the login password at a Mac, as a signature by that Mac's person key (keys.ts)
// over what the person said yes to. Taskbox.app makes it (app/Sources/PersonKey.swift); the box that acts checks
// it here. Every Mac has a person key, so there is no other way to say yes. The caller's
// word that a person was there counts for nothing: approve, deny, confirm-code, set-up-again and remove each
// need this proof, from the Mac the request comes from, about this box, this action and this item, made just now.
// set-offers takes one too, and the engine needs it only for a change that lowers a safety setting (B.offers): its
// id is the settings asked for (offersId), so a yes to one change is never a yes to another.
import type { Command, Offers, WorkKind } from "../engine/index.ts";
import { SKEW_MS } from "../engine/index.ts";
import { signsInProcess } from "./sshsig.ts";

export const PERSON_NS = "taskbox-person";
export const PERSON_ACTIONS = ["approve", "deny", "confirm-code", "set-up-again", "remove", "set-offers"] as const;
export type PersonAction = (typeof PERSON_ACTIONS)[number];
// The actions that always need the proof; set-offers needs it only to lower a setting, which the engine judges.
const ALWAYS = ["approve", "deny", "confirm-code", "set-up-again", "remove"] as const;

// The settings a set-offers proof says yes to: what is on, and the caps when it sets them. The app makes the same
// (Person.offersId in app/Sources/Actions.swift).
export const OFFER_KEYS = ["vm", "host", "github", "noSecrets", "ask", "private"] as const;
export const offersId = (o: Offers, caps?: Record<WorkKind, number>): string =>
  `${OFFER_KEYS.filter((k) => o[k]).join("+") || "none"}${caps ? `;${caps.macos},${caps.linux},${caps.host}` : ""}`;

export interface Proof {
  mac: string; // the Mac the person was at, whose person key signed
  on: string; // the box it acts on
  action: PersonAction;
  id: string; // the item (approve, deny), the peer (confirm-code), or the box (set-up-again, remove; BOX;everything for Remove everything)
  at: number;
  sig: string; // armoured SSH signature of text(proof), under taskbox-person, with the user-present flag
}

// The bytes signed: one field a line. Every field is a name, an id or a number, none of which holds a newline.
export const proofText = (p: Omit<Proof, "sig">): string => `taskbox-person v1\n${p.mac}\n${p.on}\n${p.action}\n${p.id}\n${p.at}\n`;

export const needsPerson = (c: { type: string }): c is { type: (typeof ALWAYS)[number] } => (ALWAYS as readonly string[]).includes(c.type);

// What a command's proof must name as its id.
export function proofId(c: Command, box: string): string | undefined {
  switch (c.type) {
    case "approve":
    case "deny":
      return c.id;
    case "confirm-code":
      return c.peer;
    case "set-up-again":
      return box;
    // Remove everything deletes the person's VM images too: its yes names that, so a yes to keeping them never deletes them.
    case "remove":
      return c.everything ? `${box};everything` : box;
    case "set-offers":
      return offersId(c.offers, c.caps);
    default:
      return undefined;
  }
}

// Why proof doesn't show a person at mac said yes to command c on box, or undefined when it does.
export function proofProblem(c: Command, proof: unknown, o: { box: string; mac: string; key: string | undefined; now: number }): string | undefined {
  const verb = { approve: "Approving", deny: "Denying", "confirm-code": "Confirming a pairing", "set-up-again": "Setting up again", remove: "Removing taskbox", "set-offers": "Changing what this Mac offers" }[c.type as PersonAction];
  const how = `in Taskbox's menu on ${o.mac}, with Touch ID or the Mac's password`;
  if (!o.key)
    return o.mac === o.box
      ? `${verb} needs a person ${how}, and Taskbox hasn't made this Mac's approval key yet: open Taskbox on ${o.mac} once, then try again.`
      : `${verb} needs a person ${how}, and ${o.box} has no approval key from ${o.mac}: unpair ${o.mac} and pair again.`;
  const p = proof as Partial<Proof> | undefined;
  if (!p || typeof p !== "object" || typeof p.sig !== "string" || typeof p.at !== "number") return `${verb} needs a person: do it ${how}.`;
  if (p.mac !== o.mac || p.on !== o.box || p.action !== c.type || p.id !== proofId(c, o.box)) return `the approval is for something else, so ${c.type} wasn't done`;
  if (Math.abs(o.now - p.at) > SKEW_MS) return "the approval is more than 5 min old or ahead: check both Macs' clocks, then try again";
  return signsInProcess(o.key, proofText(p as Proof), p.sig, PERSON_NS, true) ? undefined : `the approval doesn't check against ${o.mac}'s approval key, so ${c.type} wasn't done`;
}
