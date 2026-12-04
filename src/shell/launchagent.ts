// The background process as a plain per-user LaunchAgent (spike 10: it runs Tart with no terminal). It runs
// as the logged-in user, only in their GUI session, and launchd restarts it if it dies. No LaunchDaemon, no
// root. The app will register the same agent with SMAppService.agent; until then the CLI places the plist.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Runner } from "../controller/run.ts";

export const LABEL = "is.seams.taskbox.agent";
export const LAUNCHCTL = "/bin/launchctl";
export const CLI_LINK = "/usr/local/bin/taskbox"; // placed by the pkg

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function plist(label: string, argv: string[], log: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${esc(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argv.map((a) => `    <string>${esc(a)}</string>`).join("\n")}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${esc(log)}</string>
  <key>StandardErrorPath</key><string>${esc(log)}</string>
</dict>
</plist>
`;
}

export interface AgentPlace {
  run: Runner;
  uid: number;
  home: string;
  label?: string;
}

export const plistPath = (home: string, label = LABEL) => join(home, "Library", "LaunchAgents", `${label}.plist`);

// Places the plist and starts it in this user's GUI domain. Placing it again restarts it on the new argv.
export async function install(p: AgentPlace, argv: string[], log: string): Promise<{ ok: true } | { ok: false; why: string }> {
  const label = p.label ?? LABEL;
  const path = plistPath(p.home, label);
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(dirname(log), { recursive: true });
  await remove(p);
  writeFileSync(path, plist(label, argv, log), { mode: 0o644 });
  const r = await p.run([LAUNCHCTL, "bootstrap", `gui/${p.uid}`, path], { limitMs: 30_000, maxBytes: 64_000 });
  return r.code === 0 ? { ok: true } : { ok: false, why: `launchctl couldn't start taskbox (exit ${r.code}): ${r.stderr.trim().slice(0, 160)}` };
}

export async function remove(p: AgentPlace): Promise<void> {
  const label = p.label ?? LABEL;
  await p.run([LAUNCHCTL, "bootout", `gui/${p.uid}/${label}`], { limitMs: 30_000, maxBytes: 64_000 });
  const path = plistPath(p.home, label);
  if (existsSync(path)) rmSync(path);
}

export async function running(p: AgentPlace): Promise<boolean> {
  const r = await p.run([LAUNCHCTL, "print", `gui/${p.uid}/${p.label ?? LABEL}`], { limitMs: 10_000, maxBytes: 256_000 });
  return r.code === 0 && /state = running/.test(r.stdout);
}
