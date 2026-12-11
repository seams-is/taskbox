// A person's proof: Touch ID or the login password at a Mac, as a signature by that Mac's person key (keys.ts)
// over what the person said yes to. Taskbox.app makes it (app/Sources/PersonKey.swift); the box that acts checks
// it here. Every Mac has a person key, so there is no other way to say yes. The caller's
// word that a person was there counts for nothing: approve, deny, confirm-code, set-up-again and remove each
// need this proof, from the Mac the request comes from, about this box, this action and this item, made just now.
// set-whole-mac needs it too: it names the account whole-Mac work runs in, a safety setting like any other (its id
// is the account's name). set-offers takes one too, and the engine needs it only for a change that lowers a safety
// setting (B.offers): its id is the settings asked for (offersId), so a yes to one change is never a yes to another.
// Setup's first yes covers both at once (BOTH): what the Mac offers and the whole-Mac account, named together in
// its id, so the person is asked once; each gate checks its own part.
import type { Command, Offers, WorkKind } from "../engine/index.ts";
import { SKEW_MS } from "../engine/index.ts";
import { signsInProcess } from "./sshsig.ts";
import { say } from "../copy/copy.ts";

export const PERSON_NS = "taskbox-person";
export const PERSON_ACTIONS = ["approve", "deny", "confirm-code", "set-up-again", "remove", "set-whole-mac", "set-offers", "storage-close", "storage-delete", "bucket-remove", "bucket-set"] as const;
export type PersonAction = (typeof PERSON_ACTIONS)[number];
// The actions that always need the proof; set-offers needs it only to lower a setting, which the engine judges.
const ALWAYS = ["approve", "deny", "confirm-code", "set-up-again", "remove", "set-whole-mac"] as const;

// One yes to setup's two choices: its id is offersId, then "|", then the account's name (which holds no "|").
export const BOTH = "set-offers-whole-mac";
export type ProofAction = PersonAction | typeof BOTH;
export const bothId = (o: Offers, account: string, caps?: Record<WorkKind, number>): string => `${offersId(o, caps)}|${account}`;

// The settings a set-offers proof says yes to: what is on, and the caps when it sets them. The app makes the same
// (Person.offersId in app/Sources/Actions.swift).
export const OFFER_KEYS = ["vm", "host", "github", "noSecrets", "ask", "private", "storage"] as const;
export const offersId = (o: Offers, caps?: Record<WorkKind, number>): string =>
  `${OFFER_KEYS.filter((k) => o[k]).join("+") || "none"}${caps ? `;${caps.macos},${caps.linux},${caps.host}` : ""}`;

export interface Proof {
  mac: string; // the Mac the person was at, whose person key signed
  on: string; // the box it acts on
  action: ProofAction;
  id: string; // the item (approve, deny), the peer (confirm-code), or the box (set-up-again, remove; BOX;everything for Remove everything)
  at: number;
  sig: string; // armoured SSH signature of text(proof), under taskbox-person, with the user-present flag
}

// The bytes signed: one field a line. Every field is a name, an id or a number, none of which holds a newline.
// not copy: what a person's key signs
export const proofText = (p: Omit<Proof, "sig">): string => `taskbox-person v1\n${p.mac}\n${p.on}\n${p.action}\n${p.id}\n${p.at}\n`;

// What a storage-close yes names, and a bucket-set yes. The app makes the same (Person in app/Sources/Actions.swift).
export const storageCloseId = (box: string, e: { now?: boolean; keep: boolean }): string => `${box};${e.now ? "now" : "later"};${e.keep ? "keep" : "delete"}`;
export const bucketSetId = (b: { name: string; id: string; historyDays: number; expireDays?: number }): string => `${b.name};${b.id};${b.historyDays};${b.expireDays ?? "none"}`;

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
    // The account by name, as the person picked it; none: whole-Mac work set to no account.
    case "set-whole-mac":
      return c.account?.name ?? "none";
    case "set-offers":
      return offersId(c.offers, c.caps);
    // Storage closed now, or with its data deleted, or its kept data deleted: this Mac's store, named by the Mac,
    // and for closing, how (so a yes to keeping the data is never a yes to deleting it).
    case "storage-close":
      return storageCloseId(box, c);
    case "storage-delete":
      return box;
    // A bucket removed, or kept for less time: by name, and for a change, the settings it keeps (bucketSetId).
    case "bucket-remove":
      return c.name;
    case "bucket-set":
      return bucketSetId(c.bucket);
    default:
      return undefined;
  }
}

const VERB = { approve: "person.verb-approve", deny: "person.verb-deny", "confirm-code": "person.verb-confirm-code", "set-up-again": "person.verb-set-up-again", remove: "person.verb-remove", "set-whole-mac": "person.verb-set-whole-mac", "set-offers": "person.verb-set-offers", "storage-close": "person.verb-storage-close", "storage-delete": "person.verb-storage-delete", "bucket-remove": "person.verb-bucket-remove", "bucket-set": "person.verb-bucket-set" } as const satisfies Record<PersonAction, string>;

// Why proof doesn't show a person at mac said yes to command c on box, or undefined when it does.
export function proofProblem(c: Command, proof: unknown, o: { box: string; mac: string; key: string | undefined; now: number }): string | undefined {
  const verb = say(VERB[c.type as PersonAction]);
  const how = say("person.how", { mac: o.mac });
  if (!o.key)
    return o.mac === o.box
      ? say("person.no-key-here", { verb, how, mac: o.mac })
      : say("person.no-key-there", { verb, how, me: o.box, mac: o.mac });
  const p = proof as Partial<Proof> | undefined;
  if (!p || typeof p !== "object" || typeof p.sig !== "string" || typeof p.at !== "number") return say("person.needed", { verb, how });
  if (p.mac !== o.mac || p.on !== o.box || !names(p, c, o.box)) return say("person.other-approval", { type: c.type });
  if (Math.abs(o.now - p.at) > SKEW_MS) return say("check.clock");
  return signsInProcess(o.key, proofText(p as Proof), p.sig, PERSON_NS, true) ? undefined : say("person.bad-signature", { mac: o.mac, type: c.type });
}

// Whether the proof says yes to this command: its own action and id, or setup's yes to both naming its part.
function names(p: Partial<Proof>, c: Command, box: string): boolean {
  if (p.action === c.type) return p.id === proofId(c, box);
  if (p.action !== BOTH || typeof p.id !== "string" || (c.type !== "set-offers" && c.type !== "set-whole-mac")) return false;
  const cut = p.id.lastIndexOf("|");
  if (cut < 0) return false;
  return c.type === "set-offers" ? p.id.slice(0, cut) === proofId(c, box) : !!c.account && p.id.slice(cut + 1) === c.account.name;
}
