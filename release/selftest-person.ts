// The agent's half of selftest-person.sh. text AT: the proof text a person at "vm" signs to remove taskbox there
// at AT. check AT PUB SIG: an agent whose approval key is PUB (as the app wrote it) takes that signature as the
// person's yes, and takes nothing without it. Exit 0 when it does.
import { readFileSync } from "node:fs";
import { proofText } from "../src/shell/person.ts";
import { machineId } from "../src/engine/index.ts";
import { FakeClock, installed, mac } from "../test/shell-kit.ts";

const [what, atText, pub, sigFile] = process.argv.slice(2);
const at = Number(atText);
const clock = new FakeClock();
// A fixed device key, so the text and the check name the same machine; this agent sends no message.
const DEVICE = "taskbox-selftest-device";
const m = mac("vm", { clock, key: { key: DEVICE, sign: async () => "" }, person: { key: pub ?? "", sign: async () => "" } });
const vm = machineId(DEVICE);
const p = { machine: vm, on: vm, action: "remove" as const, id: vm, at };
if (what === "text") {
  process.stdout.write(proofText(p));
  process.exit(0);
}
if (what !== "check" || !pub || !sigFile) {
  console.log("usage: bun release/selftest-person.ts text AT | check AT PUB SIGFILE");
  process.exit(2);
}
clock.t = at + 5_000;
await m.agent.start({ loop: false });
// Offering nothing lowers no setting, so setup needs no other yes from the person.
installed(m.agent, { vm: false, host: false, github: false, noSecrets: false });
const fail = (why: string) => (console.log(`failed: ${why}`), process.exit(1));
const bare = m.agent.local({ type: "remove" });
if (bare.ok) fail("the Mac's own socket removed taskbox with no proof");
const yes = m.agent.local({ type: "remove" }, { ...p, sig: readFileSync(sigFile, "utf8") });
if (!yes.ok) fail(`the agent refused the signature: ${yes.why}`);
console.log(`the agent pinned ${pub.slice(0, 60)}..., refused the bare socket ("${bare.ok ? "" : bare.why}"), and took the signed yes: taskbox is ${m.agent.model.install.state}`);
