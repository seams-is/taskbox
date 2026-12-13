// The agent's half of selftest-person.sh. text AT: the proof text a person at "vm" signs to remove Workshop there
// at AT. check AT PUB SIG: an agent whose approval key is PUB (as the app wrote it) takes that signature as the
// person's yes, and takes nothing without it. Exit 0 when it does.
import { readFileSync } from "node:fs";
import { proofText } from "../src/shell/person.ts";
import { FakeClock, installed, mac } from "../test/shell-kit.ts";

const [what, atText, pub, sigFile] = process.argv.slice(2);
const at = Number(atText);
const p = { mac: "vm", on: "vm", action: "remove" as const, id: "vm", at };
if (what === "text") {
  process.stdout.write(proofText(p));
  process.exit(0);
}
if (what !== "check" || !pub || !sigFile) {
  console.log("usage: bun release/selftest-person.ts text AT | check AT PUB SIGFILE");
  process.exit(2);
}
const clock = new FakeClock();
clock.t = at + 5_000;
const m = mac("vm", { clock, person: { key: pub, sign: async () => "" } });
await m.agent.start({ loop: false });
// Offering nothing lowers no setting, so setup needs no other yes from the person.
installed(m.agent, { vm: false, host: false, github: false, noSecrets: false, ask: false });
const fail = (why: string) => (console.log(`failed: ${why}`), process.exit(1));
const bare = m.agent.local({ type: "remove" });
if (bare.ok) fail("the Mac's own socket removed Workshop with no proof");
const yes = m.agent.local({ type: "remove" }, { ...p, sig: readFileSync(sigFile, "utf8") });
if (!yes.ok) fail(`the agent refused the signature: ${yes.why}`);
console.log(`the agent pinned ${pub.slice(0, 60)}..., refused the bare socket ("${bare.ok ? "" : bare.why}"), and took the signed yes: Workshop is ${m.agent.model.install.state}`);
