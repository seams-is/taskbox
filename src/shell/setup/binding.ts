// The account bound to this Mac, by UID and GeneratedUID, never by name. The pkg's postinstall (beside this
// file) writes it as root, once, machine-wide, so a second account that opens Workshop can't set up a second box
// on the same Mac. Only a root-owned file in a root-owned folder, writable by no one else, is believed. In a
// checkout, with no pkg installed, a stand-in in the user's own folder takes its place.
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Account } from "../../engine/index.ts";

export const MACHINE_BINDING = "/Library/Application Support/Workshop/binding.json"; // not copy: a path

export interface Binding {
  read(): Account | undefined;
  write(a: Account): void;
  machine(): boolean; // the pkg wrote it
}

const GUID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;

export function parseBinding(text: string): Account | undefined {
  try {
    const v = JSON.parse(text) as Account;
    return Number.isInteger(v.uid) && v.uid > 0 && typeof v.guid === "string" && GUID.test(v.guid.toUpperCase()) && typeof v.name === "string" ? { uid: v.uid, guid: v.guid.toUpperCase(), name: v.name } : undefined;
  } catch {
    return undefined;
  }
}

// root's, and no one else may write it or its folder: anything else could be any account's word.
export function rootsOnly(path: string, rootUid = 0): boolean {
  try {
    for (const p of [path, dirname(path)]) {
      const s = lstatSync(p);
      if (s.isSymbolicLink() || s.uid !== rootUid || (s.mode & 0o022) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function readMachineBinding(path = MACHINE_BINDING, rootUid = 0): Account | undefined {
  if (!rootsOnly(path, rootUid)) return undefined;
  try {
    return parseBinding(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

export const fileBinding = (userPath: string, machinePath = MACHINE_BINDING, rootUid = 0): Binding => ({
  machine: () => existsSync(machinePath),
  read: () => (existsSync(machinePath) ? readMachineBinding(machinePath, rootUid) : (() => {
    try {
      return parseBinding(readFileSync(userPath, "utf8"));
    } catch {
      return undefined;
    }
  })()),
  write(a) {
    if (existsSync(machinePath)) return; // the pkg's record is the one; it changes only by Remove and reinstall
    mkdirSync(dirname(userPath), { recursive: true, mode: 0o700 });
    writeFileSync(userPath, `${JSON.stringify(a)}\n`, { mode: 0o600 });
  },
});
