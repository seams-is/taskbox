// Adds the second release key: bun release/addkey.ts VERSION KEY.pub, in a clone, for the release PR of VERSION.
// Pins the key in signers/allowed_signers and writes signers/transition.json, the change from the one key pinned
// now, which that key signs (docs/release.md). Signs nothing itself.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NAMESPACE, PRINCIPAL, signerFingerprint, signerLines, signersProblem, VERSION } from "../src/release.ts";
import { changeOf, parseTransition, TRANSITION, TRANSITION_SIG } from "../src/release/signers.ts";

const [version, pub] = process.argv.slice(2);
const stop = (why: string) => (console.error(why), process.exit(1));
if (!version || !VERSION.test(version) || !pub) stop("usage: bun release/addkey.ts VERSION KEY.pub (VERSION is the release that carries the change, such as 4.0.0-rc.6)");
const dir = join(import.meta.dir, "..", "signers");
const file = join(dir, "allowed_signers");
const pinned = readFileSync(file, "utf8");
const m = /^(sk-ecdsa-sha2-nistp256@openssh\.com) ([A-Za-z0-9+/]+={0,2})(?: |$)/.exec(readFileSync(pub!, "utf8").trim());
if (!m) stop(`${pub} isn't the public half of an ecdsa-sk key`);
const line = `${PRINCIPAL} namespaces="${NAMESPACE}" ${m![1]} ${m![2]} offline ${new Date().toISOString().slice(0, 10)}`;
const next = [...signerLines(pinned), line];
const why = signersProblem(`${next.join("\n")}\n`);
if (why) stop(`the key can't be added: ${why}`);
const old = signerLines(pinned).map((l) => signerFingerprint(l)!).sort();
const text = `${JSON.stringify({ v: 1, type: "signers", old, new: next, fromVersion: version })}\n`;
const c = changeOf(pinned, parseTransition(text)!, version!);
if (typeof c === "string") stop(`the change can't apply: ${c}`);
writeFileSync(file, `${pinned.trimEnd()}\n# The offline key, added for v${version}.\n${line}\n`);
writeFileSync(join(dir, "..", TRANSITION), text);
if (existsSync(join(dir, "..", TRANSITION_SIG))) rmSync(join(dir, "..", TRANSITION_SIG));
console.log(`Pinned ${signerFingerprint(line)} and wrote ${TRANSITION}. Sign it with each key pinned before (${old.join(", ")}):`);
console.log(`  SSH_SK_PROVIDER=/usr/lib/ssh-keychain.dylib /usr/bin/ssh-keygen -Y sign -n ${NAMESPACE} -f ~/.ssh/taskbox-release/id_ecdsa_sk_rk_taskbox-release ${TRANSITION}`);
