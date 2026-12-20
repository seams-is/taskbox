// Child of test/bench.test.ts: loads a big model as the agent holds it and prints its resident memory in MB.
import { answer, installed, paired, MAC_B, MAC_C, NAME_B, NAME_C, KEY_B, KEY_C } from "./engine-kit.ts";
import { bigItems } from "./bench-kit.ts";

const b = paired(installed(), [[NAME_B, KEY_B], [NAME_C, KEY_C]]);
const items = bigItems(5000);
Object.assign(b.m.items, items);
// Three peers, each last read with 5,000 items of its own.
const theirs = Object.values(items).map((i) => ({ id: i.id, state: i.state, from: i.from, kind: i.kind, reason: i.reason }));
answer(b, MAC_B, { items: theirs as never });
answer(b, MAC_C, { items: theirs as never });
Bun.gc(true);
console.log(Math.round(process.memoryUsage.rss() / 1e6), Object.keys(b.m.items).length);
