// The agent's half of selftest-person.sh. text AT: the proof text a person at "vm" signs to approve ws there at
// AT. check AT PUB SIG: an agent whose approval key is PUB (as the app wrote it) takes that signature as the
// person's yes, and takes nothing without it. Exit 0 when it does.
import { readFileSync } from "node:fs";
import { proofText } from "../src/shell/person.ts";
import { FakeClock, installed, mac } from "../test/shell-kit.ts";

const [what, atText, pub, sigFile] = process.argv.slice(2);
const at = Number(atText);
const p = { mac: "vm", on: "vm", action: "approve" as const, id: "ws", at };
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
installed(m.agent);
const fail = (why: string) => (console.log(`failed: ${why}`), process.exit(1));
if (!m.agent.local({ type: "submit", item: { id: "ws", kind: "host", shape: "workspace", memoryGB: 1, wholeMac: true } }).ok) fail("the workspace wasn't taken");
if (m.agent.model.items.ws?.state !== "asking") fail(`ws is ${m.agent.model.items.ws?.state}, not asking`);
const bare = m.agent.local({ type: "approve", id: "ws" });
if (bare.ok) fail("the Mac's own socket approved with no proof");
const yes = m.agent.local({ type: "approve", id: "ws" }, { ...p, sig: readFileSync(sigFile, "utf8") });
if (!yes.ok) fail(`the agent refused the signature: ${yes.why}`);
console.log(`the agent pinned ${pub.slice(0, 60)}..., refused the bare socket ("${bare.ok ? "" : bare.why}"), and took the signed yes: ws is ${m.agent.model.items.ws!.state}, approved by ${m.agent.model.items.ws!.approvedBy}`);
