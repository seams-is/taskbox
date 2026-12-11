// What a person should see reaches the watch view the app draws: notices (a peer's word, a pairing code,
// removal's last word), kept to the latest few, and approval requests in "Needs you" with their item.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { NOTICES_KEPT } from "../src/shell/agent.ts";
import { localHandler } from "../src/shell/service.ts";
import { fileBinding } from "../src/shell/setup.ts";
import { confirm, FakeClock, installed, mac, Net, OFFERS, settle } from "./shell-kit.ts";
import { tmp } from "./tmpclean.ts";

test("notices and approval requests show in watch, a line each time; only the latest are kept", async () => {
  const clock = new FakeClock();
  const net = new Net();
  const a = mac("mac-a", { clock, net });
  const b = mac("the-box", { clock, net });
  for (const m of [a, b]) await m.agent.start({ loop: false }), installed(m.agent, { ...OFFERS, ask: m === b });
  const dir = tmp("notices-");
  const handle = localHandler(a.agent, {} as never, fileBinding(join(dir, "binding.json"), join(dir, "none")), "4.0.0");
  const lines: Record<string, unknown>[] = [];
  await handle({ op: "watch" }, (v) => void lines.push(v as Record<string, unknown>), () => {}, () => {});
  expect(lines).toHaveLength(1);

  // Pairing's code is a notice: it shows in the next line, and is still logged.
  const r = await a.agent.pair("the-box");
  if (!r.ok) throw new Error(r.why);
  await settle();
  const last = () => lines.at(-1)!.notices as { id: string; at: number; text: string }[];
  expect(last().map((n) => n.text)).toContainEqual(expect.stringMatching(/^Pairing with the-box\. Code \d{3} \d{3}: if the-box shows the same, approve in Taskbox on both Macs\.$/));
  expect(a.notices.some((n) => n.startsWith("Pairing with the-box"))).toBe(true);
  await confirm(a, "the-box", b.agent.pairing()[0]!.code);
  await confirm(b, "mac-a", r.code);
  await settle();

  // A workspace from mac-a on a box that asks first asks there, and only there: never in mac-a's "Needs you".
  expect((await a.agent.remote("the-box", { type: "submit", item: { id: "ws", kind: "host", shape: "workspace", memoryGB: 8, wholeMac: true } })).ok).toBe(true);
  await a.agent.readPeers();
  const needs = (lines.at(-1)!.view as { needsYou: { id?: string; mac: string }[] }).needsYou;
  expect(needs.filter((n) => n.id === "ws")).toEqual([]);
  expect(b.agent.view().needsYou).toContainEqual(expect.objectContaining({ mac: "the-box", id: "ws", action: "Approve or Deny" }));

  // A job of this Mac ending on a peer is a notice here, from the read its tell asks for.
  b.agent.apply({ type: "cancel", by: { mac: "the-box", at: clock.now() }, id: "ws" });
  await settle();
  await settle();
  expect(last().map((n) => n.text)).toContainEqual(expect.stringMatching(/^the-box: ws cancelled: /));

  for (let i = 0; i < NOTICES_KEPT + 5; i++) a.agent.notice(`n${i}`);
  expect(last()).toHaveLength(NOTICES_KEPT);
  expect(last().at(-1)!.text).toBe(`n${NOTICES_KEPT + 4}`);
  expect(new Set(last().map((n) => n.id)).size).toBe(NOTICES_KEPT);
});
