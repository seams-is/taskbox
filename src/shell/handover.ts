// The person key's handover (rc.6). Before rc.6 this Mac's person key was a Secure Enclave key whose handle was a
// file (key/person.key), and each paired Mac pinned it at pairing. rc.6 makes a new one in Workshop's protected
// keychain. So paired Macs keep taking approvals from here with no pairing again, Workshop.app signs a statement
// "old key hands over to new key" with the old key, once, with the person's Touch ID or password
// (PersonKey.swift handOver), and this Mac sends it to each paired Mac inside a message its device key signs.
// Each takes the new key only if the statement checks against the person key it pinned, from the Mac whose
// device key it pinned (tables.ts P8). The statement and the old key's files stay until every paired Mac has
// taken it. If the old key is gone or can't be read, no statement can be made: each paired Mac shows it must be
// paired again.
import { say } from "../copy/copy.ts";
import { PERSON_NS } from "./person.ts";
import { signsInProcess, skKeyProblem } from "./sshsig.ts";

// What Workshop.app says of the old key (Workshop --person-key, its second line): made, the statement, old's
// signature; due, the old key is here and not yet signed with; lost, it is gone or can't be read.
export type Handover = { state: "made"; old: string; sig: string } | { state: "due" } | { state: "lost" };
// The files that go once every paired Mac has taken it, in the key folder.
export const HANDOVER_FILES = ["person.handover", "person.key", "person.pub"] as const;

// not copy: what the old key signs
export const handoverText = (old: string, next: string): string => `workshop-person handover v1\n${old}\n${next}\n`;

// Why old's signature doesn't hand over from old to next, or undefined when it does.
export function handoverProblem(mac: string, old: unknown, next: unknown, sig: unknown): string | undefined {
  if (skKeyProblem(old) || skKeyProblem(next) || typeof sig !== "string") return say("handover.bad-sig", { mac });
  return signsInProcess(old as string, handoverText(old as string, next as string), sig, PERSON_NS, true) ? undefined : say("handover.bad-sig", { mac });
}

// The app's second line, read: "handover OLD-LINE SIG-BASE64", "handover-due" or "handover-lost". Anything
// else after "handover" can't be sent, so it is lost.
export function handoverOf(line: string | undefined): Handover | undefined {
  const w = (line ?? "").trim().split(/\s+/);
  if (w[0] === "handover-due") return { state: "due" };
  if (w[0] === "handover-lost") return { state: "lost" };
  if (w[0] !== "handover") return undefined;
  const old = w.slice(1, 3).join(" ");
  const sig = w.length === 4 ? Buffer.from(w[3]!, "base64").toString("utf8") : "";
  return skKeyProblem(old) || !sig.startsWith("-----BEGIN SSH SIGNATURE-----") ? { state: "lost" } : { state: "made", old, sig }; // not copy: ssh's armour
}
