// Pins taskbox's keys, in a clone, for a release PR (docs/release.md). Signs nothing itself.
//   bun release/addkey.ts root ROOT.pub              pins the root key, once
//   bun release/addkey.ts release VERSION KEY.pub    replaces the release key, and writes signers/transition.json
//                                                    for the root key to sign
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NAMESPACE, PRINCIPAL, signerFingerprint, signerLines, signersProblem, VERSION } from "../src/release.ts";
import { changeOf, parseTransition, ROOT, ROOT_KEY, rootOf, TRANSITION, TRANSITION_SIG } from "../src/release/signers.ts";

const REPO = join(import.meta.dir, "..");
const stop = (why: string): never => (console.error(why), process.exit(1));
const today = new Date().toISOString().slice(0, 10);
const pubOf = (file: string, type: string) => new RegExp(`^${type} ([A-Za-z0-9+/]+={0,2})(?: |$)`).exec(readFileSync(file, "utf8").trim())?.[1] ?? stop(`${file} isn't the public half of a ${type} key`);
const [what, ...args] = process.argv.slice(2);

if (what === "root" && args.length === 1) {
  const file = join(REPO, ROOT_KEY);
  const text = readFileSync(file, "utf8");
  if (rootOf(text) !== "") stop(`${ROOT_KEY} pins a root key already: it never changes by an update`);
  writeFileSync(file, `${text.trimEnd()}\n${ROOT} namespaces="${ROOT}" ssh-ed25519 ${pubOf(args[0]!, "ssh-ed25519")} root ${today}\n`);
  console.log(`Pinned the root key in ${ROOT_KEY}. Commit it in the release PR.`);
} else if (what === "release" && args.length === 2 && VERSION.test(args[0]!)) {
  const [version, pub] = args as [string, string];
  if (!rootOf(readFileSync(join(REPO, ROOT_KEY), "utf8"))) stop(`${ROOT_KEY} pins no root key, so the release key can't change`);
  const file = join(REPO, "signers", "allowed_signers");
  const pinned = readFileSync(file, "utf8");
  const line = `${PRINCIPAL} namespaces="${NAMESPACE}" sk-ecdsa-sha2-nistp256@openssh.com ${pubOf(pub, "sk-ecdsa-sha2-nistp256@openssh.com")} secure-enclave ${today}`;
  if (signersProblem(`${line}\n`)) stop(`${pub} can't be pinned as a release key`);
  const old = signerLines(pinned).map((l) => signerFingerprint(l)!).sort();
  const text = `${JSON.stringify({ v: 1, type: "signers", old, new: [line], fromVersion: version })}\n`;
  const c = changeOf(pinned, parseTransition(text)!, version);
  if (typeof c === "string") stop(`the change can't apply: ${c}`);
  writeFileSync(file, `${pinned.split("\n").filter((l) => !signerLines(pinned).includes(l)).join("\n").trimEnd()}\n${line}\n`);
  writeFileSync(join(REPO, TRANSITION), text);
  if (existsSync(join(REPO, TRANSITION_SIG))) rmSync(join(REPO, TRANSITION_SIG));
  console.log(`Pinned ${signerFingerprint(line)} as the release key and wrote ${TRANSITION}. Sign it with the root key:`);
  console.log(`  /usr/bin/ssh-keygen -Y sign -n ${ROOT} -f ROOT_KEY_FILE ${TRANSITION}`);
} else stop("usage: bun release/addkey.ts root ROOT.pub | bun release/addkey.ts release VERSION KEY.pub");
