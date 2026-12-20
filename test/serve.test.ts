// Services on a fake Mac: a server in its own Linux VM with cloudflared beside it, live only once the URL
// answers from outside, then checked on; and the CLI's serve, services, close and extend through a real agent.
// test/serve-real.test.ts serves a real one, by choice.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Service } from "../src/engine/index.ts";
import { type Io, durationOf, main, repoOf } from "../src/shell/main.ts";
import { localHandler } from "../src/shell/service.ts";
import { fileBinding } from "../src/shell/setup.ts";
import type { Agent } from "../src/shell/agent.ts";
import { CHECK_EVERY_MS, CLOUDFLARED, outsideCheck, serveOrderOf } from "../src/shell/work/serve.ts";
import { STARTED } from "../src/shell/work/launch.ts";
import { confirm, FakeClock, id, installed, mac, Net, settle } from "./shell-kit.ts";
import { of, rig, TART, types, type Rig } from "./work-fake.ts";
import { tmp } from "./tmpclean.ts";

const CF = "/home/admin/.taskbox/cloudflared";
const AS_SERVER = ["/usr/bin/sudo", "-n", "-H", "-u", "taskbox-server", "--"];
const URL = "https://quiet-river-1234.trycloudflare.com";

function service(id: string, over: Partial<Service> = {}): Service {
  return { id, port: 8000, memoryGB: 2, forMs: 3_600_000, exit: "cloudflare-quick", state: "starting", from: "the-box", since: 0, startedAt: 0, until: 3_600_000, vm: `tb-${id}`, ...over };
}

// A server that stays up, a quick tunnel that prints its URL, and DNS that answers once `resolves` is set.
function served(r: Rig, o: { resolves?: boolean; status?: number } = {}) {
  const dns = { resolves: o.resolves ?? true, status: o.status ?? 200, offline: false };
  r.mac.commands.set("python3", (_a, c) => c.line(STARTED));
  r.mac.commands.set(CF, (_a, c) => {
    c.line(STARTED);
    c.line("INF Requesting new quick Tunnel on trycloudflare.com...");
    c.line(`INF |  ${URL}  |`);
  });
  r.mac.curl = (argv) => {
    if (dns.offline) return { out: "", code: 6 }; // curl: couldn't resolve or connect
    if (argv.some((a) => a.includes("dns-query"))) return { out: dns.resolves ? JSON.stringify({ Answer: [{ type: 5, data: "x." }, { type: 1, data: "104.16.0.1" }] }) : JSON.stringify({ Status: 3 }) };
    return { out: String(dns.status) };
  };
  return dns;
}

const guestArgv = (r: Rig) => r.mac.argvs.filter((a) => a[0] === TART && a[1] === "exec").map((a) => a.slice(a[2] === "-i" ? 4 : 3));

describe("the service executor", () => {
  test("quick tunnel: VM behind Softnet, code in, pinned cloudflared, server and tunnel, live only once checked from outside", async () => {
    const r = rig();
    const dir = tmp("site-");
    writeFileSync(join(dir, "index.html"), "hello");
    r.services.set("web", service("web"));
    r.orders.set("web", { image: "ghcr.io/cirruslabs/ubuntu:latest", source: { dir } } as never);
    const dns = served(r, { resolves: false });
    await r.work.handle({ do: "start-service", id: "web", vm: "tb-web" });
    await r.mac.advance(0);
    const run = r.mac.tartArgvs("run")[0]!;
    expect(run).toContain("--net-softnet");
    expect(r.mac.argvs).toContainEqual(["/usr/bin/tar", "-cf", join(r.root, "items", "web", "code.tar"), "--exclude", ".?*", "-C", dir, "."]);
    const g = guestArgv(r);
    expect(g).toContainEqual(["/bin/sh", "-c", expect.stringContaining("sha256sum -c"), "sh", "/home/admin/.taskbox", CLOUDFLARED.url, CLOUDFLARED.sha256]);
    expect(g.find((a) => a.includes("python3"))?.slice(AS_SERVER.length + 5)).toEqual(["python3", "-m", "http.server", "8000", "--bind", "127.0.0.1"]);
    expect(g.find((a) => a.includes(CF))?.slice(5)).toEqual([CF, "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:8000"]);
    const server = r.mac.children.find((c) => c.o.argv.includes("python3"))!;
    expect(server.o.stdin).toContain("export PORT='8000'");
    // The name doesn't resolve yet: not live, however often it is tried.
    await r.mac.advance(20_000);
    expect(types(r)).not.toContain("service-live");
    dns.resolves = true;
    await r.mac.advance(2_000);
    expect(of(r, "service-live")).toEqual([{ type: "service-live", id: "web", url: URL }]);
    const resolve = r.mac.argvs.filter((a) => a[0] === "/usr/bin/curl" && a.includes("--resolve")).at(-1)!;
    expect(resolve).toEqual(expect.arrayContaining(["--resolve", "quiet-river-1234.trycloudflare.com:443:104.16.0.1", URL]));
    // Then a check every 30 s, each reported; a 530 from Cloudflare is a fail.
    dns.status = 530;
    await r.mac.advance(CHECK_EVERY_MS);
    expect(of(r, "service-check")).toEqual([{ type: "service-check", id: "web", ok: false }]);
    dns.status = 404;
    await r.mac.advance(CHECK_EVERY_MS);
    expect(of(r, "service-check").at(-1)).toEqual({ type: "service-check", id: "web", ok: true });
    // This Mac off the internet: each check says so, so it isn't counted against the service; its log says why once.
    dns.offline = true;
    await r.mac.advance(CHECK_EVERY_MS);
    await r.mac.advance(CHECK_EVERY_MS);
    expect(of(r, "service-check").slice(-2)).toEqual([
      { type: "service-check", id: "web", ok: false, offline: true },
      { type: "service-check", id: "web", ok: false, offline: true },
    ]);
    expect(readFileSync(r.work.logOf("web"), "utf8").split("can't reach the internet").length).toBe(2);
    dns.offline = false;
    await r.mac.advance(CHECK_EVERY_MS);
    expect(of(r, "service-check").at(-1)).toEqual({ type: "service-check", id: "web", ok: true });
    expect(await r.work.alive()).toEqual(["web", "tb-web"]);
    await r.work.handle({ do: "close-service", id: "web" });
    expect(types(r).at(-1)).toBe("service-closed");
    expect(r.mac.vms.has("tb-web")).toBe(false);
    expect(server.killed).toContain("KILL");
    const n = r.events.length;
    await r.mac.advance(5 * CHECK_EVERY_MS);
    expect(r.events.length).toBe(n);
    expect(readFileSync(r.work.logOf("web"), "utf8")).toContain(URL);
    expect(existsSync(join(r.root, "items", "web", "code.tar"))).toBe(false);
  });

  test("your own domain: the token goes in on stdin, never as an argument or to disk, and the URL is the domain", async () => {
    const r = rig();
    r.services.set("named", service("named", { exit: "cloudflare-named", domain: "app.example.com", token: true }));
    r.orders.set("named", { image: "ghcr.io/cirruslabs/ubuntu:latest", source: { repo: "https://github.com/example/site.git", ref: "0123456789abcdef0123456789abcdef01234567" }, token: "tok-SECRET" } as never);
    served(r);
    await r.work.handle({ do: "start-service", id: "named", vm: "tb-named" });
    await r.mac.advance(2_000);
    expect(of(r, "service-live")).toEqual([{ type: "service-live", id: "named", url: "https://app.example.com" }]);
    const tunnel = r.mac.children.find((c) => c.o.argv.includes(CF))!;
    expect(tunnel.o.argv.slice(-2)).toEqual(["http://127.0.0.1:8000", "run"]);
    expect(tunnel.o.stdin).toContain("export TUNNEL_TOKEN='tok-SECRET'");
    expect(r.mac.argvs.flat().join(" ")).not.toContain("tok-SECRET");
    expect(guestArgv(r)).toContainEqual([...AS_SERVER, "/bin/sh", "-c", expect.stringContaining("git fetch -q --depth 1"), "sh", "/home/taskbox-server/work", "https://github.com/example/site.git", "0123456789abcdef0123456789abcdef01234567"]);
    await r.work.handle({ do: "close-service", id: "named" });
  });

  test("the server runs as its own guest user with no sudo, and cloudflared as admin, so the server can't read the token", async () => {
    const r = rig();
    r.services.set("named", service("named", { exit: "cloudflare-named", domain: "app.example.com", token: true }));
    r.orders.set("named", { image: "ghcr.io/cirruslabs/ubuntu:latest", command: ["python3", "app.py"], token: "tok-SECRET" } as never);
    served(r);
    await r.work.handle({ do: "start-service", id: "named", vm: "tb-named" });
    await r.mac.advance(2_000);
    const g = guestArgv(r);
    // Made with no groups and no password: no sudo.
    expect(g).toContainEqual(["/usr/bin/sudo", "-n", "/usr/sbin/useradd", "--create-home", "--shell", "/bin/bash", "taskbox-server"]);
    expect(g.findIndex((a) => a.includes("/usr/sbin/useradd"))).toBeLessThan(g.findIndex((a) => a.includes("/bin/mkdir")));
    expect(g).toContainEqual([...AS_SERVER, "/bin/mkdir", "-p", "/home/taskbox-server/work"]);
    const server = g.find((a) => a.includes("app.py"))!;
    expect(server.slice(0, AS_SERVER.length + 3)).toEqual([...AS_SERVER, "/bin/bash", "-l", "-c"]);
    const tunnel = g.find((a) => a.includes(CF))!;
    expect(tunnel.slice(0, 3)).toEqual(["/bin/bash", "-l", "-c"]);
    // The token goes to cloudflared's process only.
    const child = (cmd: string) => r.mac.children.find((c) => c.o.argv.includes(cmd))!;
    expect(child(CF).o.stdin).toContain("tok-SECRET");
    expect(child("app.py").o.stdin).not.toContain("tok-SECRET");
    expect(child("app.py").o.stdin).toContain("export TASKBOX_WORK='/home/taskbox-server/work'");
    await r.work.handle({ do: "close-service", id: "named" });
  });

  test("refused before anything starts: a token on a no-secrets box, a token gone, a peer's folder, a bad order", async () => {
    const r = rig();
    r.services.set("a", service("a", { exit: "cloudflare-named", domain: "app.example.com", token: true, noSecrets: true }));
    r.orders.set("a", { image: "ghcr.io/cirruslabs/ubuntu:latest", token: "t" } as never);
    r.services.set("b", service("b", { exit: "cloudflare-named", domain: "app.example.com", token: true }));
    r.orders.set("b", { image: "ghcr.io/cirruslabs/ubuntu:latest" } as never);
    r.services.set("c", service("c", { from: "mac-b" }));
    r.orders.set("c", { image: "ghcr.io/cirruslabs/ubuntu:latest", source: { dir: "/Users/builder/.ssh" } } as never);
    r.services.set("e", service("e"));
    r.orders.set("e", { image: "ghcr.io/cirruslabs/ubuntu:latest", cmd: ["x"] } as never);
    for (const id of ["a", "b", "c", "e"]) await r.work.handle({ do: "start-service", id, vm: `tb-${id}` });
    expect(of(r, "service-start-failed").map((e) => [e.id, e.reason])).toEqual([
      ["a", "a tunnel token is a secret, and this Mac (or the service) takes none"],
      ["b", "its tunnel token isn't on this Mac any more (taskbox restarted): serve it again"],
      ["c", "a folder is served only by the Mac it's on, not from mac-b"],
      ["e", "the order has an unknown field, cmd"],
    ]);
    expect(r.mac.tartArgvs("clone")).toEqual([]);
  });

  test("a server that won't start fails with its own last words; no room fails at once; there is no waiting", async () => {
    const r = rig();
    r.services.set("s", service("s"));
    r.orders.set("s", { image: "ghcr.io/cirruslabs/ubuntu:latest", command: ["bun", "server.ts"] } as never);
    served(r);
    r.mac.commands.set("bun", (_a, c) => {
      c.line("taskbox: bun: command not found");
      c.exit({ code: 127 });
    });
    await r.work.handle({ do: "start-service", id: "s", vm: "tb-s" });
    await r.mac.advance(0);
    expect(of(r, "service-start-failed")).toEqual([{ type: "service-start-failed", id: "s", reason: "the server didn't start (exit 127): taskbox: bun: command not found" }]);
    await r.work.handle({ do: "close-service", id: "s" });
    expect(r.mac.vms.size).toBe(0);
    r.mac.pressure = "2";
    r.services.set("t", service("t"));
    r.orders.set("t", { image: "ghcr.io/cirruslabs/ubuntu:latest" } as never);
    await r.work.handle({ do: "start-service", id: "t", vm: "tb-t" });
    expect(of(r, "service-start-failed").at(-1)!.reason).toMatch(/^no room on this Mac: the Mac is under memory pressure \(warning\)/);
  });

  test("its VM or tunnel ending by itself loses the service at once, and the checks stop", async () => {
    const r = rig();
    for (const id of ["v", "t"]) {
      r.services.set(id, service(id, { state: "live" }));
      r.orders.set(id, { image: "ghcr.io/cirruslabs/ubuntu:latest" } as never);
    }
    served(r);
    await r.work.handle({ do: "start-service", id: "v", vm: "tb-v" });
    await r.work.handle({ do: "start-service", id: "t", vm: "tb-t" });
    await r.mac.advance(2_000);
    r.mac.vms.get("tb-v")!.child!.exit({ code: 1 });
    r.mac.children.filter((c) => c.o.argv.includes(CF) && c.o.argv.includes("tb-t"))[0]!.exit({ code: 1 });
    await r.mac.advance(0);
    expect(of(r, "service-lost").map((e) => [e.id, e.reason])).toEqual([
      ["v", "vm"],
      ["t", "tunnel"],
    ]);
    const n = r.events.length;
    await r.mac.advance(3 * CHECK_EVERY_MS);
    expect(r.events.length).toBe(n);
  });

  test("the outside check and the order, on their own", async () => {
    const r = rig();
    const dns = served(r);
    for (const [code, got] of [[200, "pass"], [404, "pass"], [500, "pass"], [502, "fail"], [530, "fail"]] as const) {
      dns.status = code;
      expect(await outsideCheck(r.mac, URL)).toBe(got);
    }
    dns.resolves = false;
    expect(await outsideCheck(r.mac, URL)).toBe("fail");
    expect(await outsideCheck(r.mac, "not a url")).toBe("fail");
    // Cloudflare's DNS itself not reached: this Mac is off the internet, which says nothing of the URL.
    dns.offline = true;
    expect(await outsideCheck(r.mac, URL)).toBe("offline");
    expect(serveOrderOf({ image: "ghcr.io/cirruslabs/ubuntu:latest", source: { dir: "relative" } })).toMatch(/full path/);
    expect(serveOrderOf({ image: "ghcr.io/cirruslabs/ubuntu:latest", source: { repo: "ssh://github.com/a/b", ref: "main" } })).toMatch(/https/);
    expect(serveOrderOf({ image: "ghcr.io/cirruslabs/ubuntu:latest", source: { repo: "https://github.com/a/b.git", ref: "--upload-pack=x" } })).toMatch(/https/);
    expect(serveOrderOf({ image: "ghcr.io/cirruslabs/ubuntu:latest", command: [] })).toMatch(/list of words/);
    expect(serveOrderOf({ image: "ghcr.io/cirruslabs/ubuntu:latest", source: { repo: "https://github.com/a/b.git", ref: "v1.2" } })).toEqual({ image: "ghcr.io/cirruslabs/ubuntu:latest", source: { repo: "https://github.com/a/b.git", ref: "v1.2" } });
  });
});

function cli(a: Agent, env: Record<string, string> = {}, folders: string[] = []) {
  const dir = tmp("serve-cli-");
  const handle = localHandler(a, {} as never, fileBinding(join(dir, "binding.json"), join(dir, "none")), "4.0.0");
  const out: string[] = [];
  const call = (req: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve) => {
      void handle(structuredClone(req), (v) => resolve(v as Record<string, unknown>), () => {}, () => {});
    });
  const io: Io = {
    call,
    stream: async () => {},
    out: (l) => void out.push(l),
    tty: true,
    prompt: async () => "",
    sleep: async () => {},
    folder: (p) => (folders.includes(p) ? p : undefined),
    env: (n) => env[n],
  };
  return { out, go: (...argv: string[]) => main(argv, io, () => a.now) };
}

describe("the CLI", () => {
  test("durations and repos", () => {
    expect([durationOf("90s"), durationOf("30m"), durationOf("2h"), durationOf("1d"), durationOf("m")]).toEqual([90_000, 1_800_000, 7_200_000, undefined, undefined]);
    expect(repoOf("example/site@abc1234")).toEqual({ repo: "https://github.com/example/site.git", ref: "abc1234" });
    expect(repoOf("https://git.example.com/a/b.git@v1")).toEqual({ repo: "https://git.example.com/a/b.git", ref: "v1" });
    expect(repoOf("./site")).toBeUndefined();
    expect(repoOf("example/site@-x")).toBeUndefined();
  });

  test("serve prints the URL once live, services lists it on every Mac; only the Mac that asked, or the box, closes or extends it", async () => {
    const clock = new FakeClock();
    const net = new Net();
    const box = mac("the-box", { clock, net });
    const b = mac("mac-b", { clock, net });
    for (const m of [box, b]) await m.agent.start({ loop: false });
    installed(box.agent);
    installed(b.agent);
    b.agent.peers.openToPairing(); // its person has Add a Mac open
    const p = await box.agent.pair("mac-b");
    if (!p.ok) throw new Error(p.why);
    expect((await confirm(box, "mac-b", b.agent.pairing()[0]!.code)).ok).toBe(true);
    expect((await confirm(b, "the-box", p.code)).ok).toBe(true);
    await settle();
    const here = cli(box.agent, {}, ["/Users/builder/site"]);
    expect(await here.go("serve", "/Users/builder/site", "8000", "--for", "30m", "--id", "web")).toBe(0);
    expect(here.out).toContain("https://web.trycloudflare.com");
    expect(here.out.at(-1)).toMatch(/live in .* s on this Mac; closes at/);
    expect(box.agent.model.services.web).toMatchObject({ state: "live", until: clock.now() + 30 * 60_000 });
    const there = cli(b.agent);
    await b.agent.readPeers();
    expect(await there.go("services")).toBe(0);
    expect(there.out.at(-1)).toMatch(/^the-box\s+web\s+live\s+https:\/\/web\.trycloudflare\.com {2}closes/);
    // web is the box's own: mac-b neither extends nor closes it.
    for (const what of ["extend", "close"]) {
      expect(await there.go(what, "web", ...(what === "extend" ? ["1h"] : []))).toBe(1);
      expect(there.out.at(-1)).toContain(`web was started by the-box: only the-box can ${what} it, so ${what} it there`);
    }
    expect(box.agent.model.services.web).toMatchObject({ state: "live", until: clock.now() + 30 * 60_000 });
    expect(await here.go("extend", "web", "1h")).toBe(0);
    expect(box.agent.model.services.web!.until).toBe(clock.now() + 90 * 60_000);
    expect(await here.go("close", "web")).toBe(0);
    expect(box.agent.model.services.web!.state).toBe("closed");
    expect(await here.go("close", "web")).toBe(1);
    // From mac-b, onto the box: a repo at a commit, never mac-b's folder. mac-b and the box both manage it.
    expect(await there.go("serve", "example/site@abc1234", "3000", "--on", "the-box", "--id", "repo")).toBe(0);
    expect(box.agent.model.services.repo).toMatchObject({ state: "live", from: id("mac-b"), port: 3000 });
    expect(await there.go("extend", "repo", "1h")).toBe(0);
    expect(await there.go("close", "repo")).toBe(0);
    expect(box.agent.model.services.repo!.state).toBe("closed");
    const folderThere = cli(b.agent, {}, ["/Users/builder/site"]);
    expect(await folderThere.go("serve", "/Users/builder/site", "8000", "--on", "the-box")).toBe(1);
    expect(folderThere.out.at(-1)).toMatch(/A folder is served from this Mac only/);
  });

  test("your own domain needs TUNNEL_TOKEN; the token stays in memory and off disk", async () => {
    const clock = new FakeClock();
    const box = mac("the-box", { clock });
    await box.agent.start({ loop: false });
    installed(box.agent);
    const none = cli(box.agent, {}, ["/s"]);
    expect(await none.go("serve", "/s", "8000", "--domain", "app.example.com")).toBe(1);
    expect(none.out.at(-1)).toMatch(/TUNNEL_TOKEN/);
    const c = cli(box.agent, { TUNNEL_TOKEN: "tok-SECRET" }, ["/s"]);
    expect(await c.go("serve", "/s", "8000", "--domain", "app.example.com", "--id", "named")).toBe(0);
    expect(box.agent.model.services.named).toMatchObject({ exit: "cloudflare-named", token: true, domain: "app.example.com" });
    expect(c.out).toContainEqual(expect.stringMatching(/a tunnel made for app\.example\.com alone, and rotate its token in Cloudflare once the service closes/));
    expect(box.exec.ctx!.payload("named")).toMatchObject({ token: "tok-SECRET" });
    const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)) : [readFileSync(join(d, e.name), "utf8")]));
    expect(files(box.dir).join("\n")).not.toContain("tok-SECRET");
    expect(await c.go("serve", "/nowhere", "8000")).toBe(1);
    expect(c.out.at(-1)).toMatch(/neither a folder on this Mac nor a repo/);
  });
});
