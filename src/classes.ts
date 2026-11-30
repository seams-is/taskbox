// Priority classes: the first rule that matches wins, and a job no rule matches is in the last class, jobs.
// An event matches only when the source vouches for it: a pull request can change a label in its own copy of the workflow.
import type { ClassRule, LabelMatch } from "./config.ts";
import type { WaitingItem } from "./source.ts";

export const LAST_CLASS = "jobs";

function labelMatches(m: LabelMatch, labels: string[]): boolean {
  return labels.some((l) => (m.equals !== undefined && l === m.equals) || (m.startsWith !== undefined && l.startsWith(m.startsWith)) || (m.endsWith !== undefined && l.endsWith(m.endsWith)));
}

export function classOf(item: WaitingItem, rules: ClassRule[]): { rank: number; name: string } {
  for (const [i, r] of rules.entries()) {
    const ev = r.when.event;
    if (ev && !(item.origin.trusted && item.origin.event !== undefined && ev.includes(item.origin.event))) continue;
    if (r.when.label && !labelMatches(r.when.label, item.labels)) continue;
    return { rank: i, name: r.name };
  }
  return { rank: rules.length, name: LAST_CLASS };
}

export function ranked(items: WaitingItem[], rules: ClassRule[]): (WaitingItem & { rank: number; className: string })[] {
  return items
    .map((it) => {
      const c = classOf(it, rules);
      return { ...it, rank: c.rank, className: c.name };
    })
    .sort((a, b) => a.rank - b.rank || a.queuedAt - b.queuedAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

