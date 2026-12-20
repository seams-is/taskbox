// Opt-in, on a Mac with the pinned Tart and the Cirrus Labs Ubuntu image cached: TASKBOX_REAL_TART=1 bun test
// test/serve-real.test.ts. Serves a tiny Python app through a real Cloudflare quick tunnel (no account, no
// token), fetches it once from outside, closes it and checks its VM is gone. It is exposed for well under 2 min.
// A Mac without taskbox's pkg has no setuid Softnet, so the VM uses Tart's own network here; nothing else may.
// TASKBOX_TART names Tart (default ~/.tart/bin/tart.app/Contents/MacOS/tart) and TASKBOX_REAL_IMAGE the image.
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { Fact, Service } from "../src/engine/index.ts";
import { realClock } from "../src/shell/clock.ts";
import type { ExecutorCtx } from "../src/shell/effects.ts";
import { folderIn } from "../src/shell/work/folder.ts";
import { realProcs, Tart, workExecutors } from "../src/shell/work/index.ts";
import { tmp } from "./tmpclean.ts";

const ON = process.env.TASKBOX_REAL_TART === "1";
const home = userInfo().homedir;
const BIN = process.env.TASKBOX_TART ?? join(home, ".tart/bin/tart.app/Contents/MacOS/tart");
const IMAGE = process.env.TASKBOX_REAL_IMAGE ?? "ghcr.io/cirruslabs/ubuntu:latest";

(ON ? test.serial : test.skip)(
  "a real service: a Python app in a Linux VM, a quick tunnel, live only once fetched from outside, then closed",
  async () => {
    const procs = realProcs(realClock);
    const root = tmp("serve-real-");
    const tartConfig = { bin: BIN, home, softnet: null, tartHome: join(home, ".tart") };
    const x = workExecutors({ procs, tart: tartConfig, uid: userInfo().uid, hostClient: "/nonexistent/taskbox-host", state: join(root, "state"), noSecrets: () => false });
    const id = `svc-real-${realClock.now().toString(36)}`;
    const vm = `tb-${id}`;
    const marker = `hello from a taskbox service ${id}`;
    const code = join(root, "app");
    mkdirSync(code);
    writeFileSync(
      join(code, "app.py"),
      [
        "import os, http.server",
        "class H(http.server.BaseHTTPRequestHandler):",
        "    def do_GET(self):",
        `        body = ${JSON.stringify(marker)}.encode()`,
        "        self.send_response(200); self.send_header('content-type', 'text/plain'); self.end_headers(); self.wfile.write(body)",
        "http.server.HTTPServer(('127.0.0.1', int(os.environ['PORT'])), H).serve_forever()",
        "",
      ].join("\n"),
    );
    const t0 = realClock.now();
    const sv: Service = { id, port: 8080, memoryGB: 2, forMs: 10 * 60_000, exit: "cloudflare-quick", state: "starting", from: "here", since: t0, startedAt: t0, until: t0 + 10 * 60_000, vm };
    const events: Fact[] = [];
    const ctx: ExecutorCtx = {
      now: () => realClock.now(),
      item: () => undefined,
      service: (s) => (s === id ? sv : undefined),
      me: () => "here",
      nameOf: (m) => m,
      payload: () => ({ image: IMAGE, source: { dir: code }, command: ["python3", "app.py"] }),
      dir: (s) => {
        mkdirSync(join(root, s), { recursive: true });
        return join(root, s);
      },
      report: (e) => {
        events.push(e);
        if (e.type === "service-live") sv.state = "live";
      },
      log: (l) => console.log(`taskbox: ${l}`),
    };
    const until = async (types: Fact["type"][], ms: number) => {
      for (let w = 0; w < ms && !events.some((e) => types.includes(e.type)); w += 250) await realClock.sleep(250);
    };
    let liveAt: number | undefined;
    let closedAt: number | undefined;
    try {
      await x.vm.handle({ do: "start-service", id, vm }, ctx);
      await until(["service-live", "service-start-failed", "service-lost"], 150_000);
      const live = events.find((e) => e.type === "service-live");
      expect(events.filter((e) => e.type !== "service-check").map((e) => e.type)).toEqual(["service-live"]);
      liveAt = realClock.now();
      const url = (live as Extract<Fact, { type: "service-live" }>).url;
      expect(url).toMatch(/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/);
      // Once from outside, as anyone would: through Cloudflare's edge, the name resolved over DNS over HTTPS.
      const host = new URL(url).hostname;
      const dns = await procs.run({ argv: ["/usr/bin/curl", "-sS", "-H", "accept: application/dns-json", `https://1.1.1.1/dns-query?name=${host}&type=A`], env: { PATH: "/usr/bin:/bin" }, timeoutMs: 15_000 });
      const ip = (JSON.parse(dns.stdout) as { Answer: { type: number; data: string }[] }).Answer.find((a) => a.type === 1)!.data;
      const got = await procs.run({ argv: ["/usr/bin/curl", "-sS", "--max-time", "15", "--resolve", `${host}:443:${ip}`, url], env: { PATH: "/usr/bin:/bin" }, timeoutMs: 20_000 });
      expect(got.stdout.trim()).toBe(marker);
      console.log(`taskbox: fetched ${url} from outside: "${got.stdout.trim()}"`);
    } finally {
      await x.vm.handle({ do: "close-service", id }, ctx);
      closedAt = realClock.now();
    }
    expect(events.at(-1)).toEqual({ type: "service-closed", id });
    expect(((await new Tart(procs, tartConfig).list()) ?? []).some((v) => v.Name === vm)).toBe(false);
    expect(await x.vm.alive()).toEqual([]);
    console.log(
      `taskbox: time to a live URL ${((liveAt! - t0) / 1000).toFixed(1)} s (VM clone and boot, code in, cloudflared fetched and checked, tunnel, outside check); ` +
        `exposed about ${((closedAt - liveAt!) / 1000).toFixed(1)} s after live; closed and VM deleted. Its log:\n${readFileSync(folderIn(ctx.dir(id)).log, "utf8")}`,
    );
    rmSync(root, { recursive: true, force: true });
  },
  240_000,
);
