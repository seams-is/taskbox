import type { Sys } from "../sys.ts";
import { readState, type SettingsFiles, updateState, type Writer } from "./inforce.ts";
import { settings } from "../copy/index.ts";

export const READ_POLLS = 40;
export const READ_POLL_MS = 500;

export async function settingsReadNow(sys: Pick<Sys, "now" | "sleep">, files: SettingsFiles, w: Writer): Promise<{ read: boolean; lines: string[] }> {
  const root = w.rootUid ?? 0;
  const was = readState(files, root);
  if (was.kind === "missing" || (was.kind === "ok" && !was.value.repo && !was.value.head)) return { read: false, lines: [settings.checkNoRepo] };
  const since = sys.now();
  await updateState(files, w, (s) => ({ state: { ...s, readNow: true }, out: undefined }));
  for (let i = 0; i < READ_POLLS; i++) {
    const s = readState(files, root);
    if (s.kind === "ok" && !s.value.readNow) {
      const v = s.value;
      const lines: string[] = [];
      if (v.problem && v.problem.at >= since) lines.push(settings.checkNotUsed(v.problem.sha ? settings.checkNotUsedSha(v.problem.sha.slice(0, 12)) : "", v.problem.why));
      else if (v.waiting) lines.push(settings.checkWaits(v.waiting.sha.slice(0, 12), v.waiting.phase === "needs-confirm" ? settings.settingsRowNextConfirm : settings.checkWaitsApply(v.waiting.sha)));
      else lines.push(settings.checkInForce((v.inUse ?? v.head?.sha ?? "unknown").slice(0, 12), v.repo ? settings.settingsCommitOfRepo(v.repo) : ""));
      return { read: true, lines };
    }
    await sys.sleep(READ_POLL_MS);
  }
  return { read: false, lines: [settings.checkNotReadYet] };
}
