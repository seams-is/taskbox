// OTLP export (telemetry.md §7, src/shell/otlp.ts): the encoders against the spec's JSON shapes, and the sender
// against a fake collector on 127.0.0.1 (Bun.serve), its timers on the fake clock. No outside network.
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUFFER_MAX, Exporter, type ExporterDeps, logLines, logsBody, metricsBody, parseLogLine, retryAfter, signalUrl } from "../src/shell/otlp.ts";
import type { Snapshot } from "../src/shell/telemetry.ts";
import { exportText } from "../src/shell/about.ts";
import { FakeClock, installed, mac, personYes, T0 } from "./shell-kit.ts";
import { tmp } from "./tmpclean.ts";

const R = { version: "4.0.0", instance: "00000000-0000-4000-8000-000000000001", host: "box", os: "darwin" };
const RES = (name: string, pid: string) => ({
  attributes: [
    { key: "service.name", value: { stringValue: name } },
    { key: "service.version", value: { stringValue: "4.0.0" } },
    { key: "service.instance.id", value: { stringValue: R.instance } },
    { key: "host.name", value: { stringValue: "box" } },
    { key: "os.type", value: { stringValue: "darwin" } },
    { key: "process.pid", value: { intValue: pid } },
  ],
});
const ns = (ms: number) => `${ms}000000`;
const START = T0 - 3_600_000;

const SNAP: Snapshot = {
  at: T0,
  start: START,
  process: { pid: 4242, uptime: 3600, memory: 52_428_800, cpu: { user: 12.5, system: 3 } },
  app: { at: T0 - 20_000, pid: 777, uptime: 7200, memory: 104_857_600 },
  jobs: {
    active: { linux: { pending: 2, executing: 1, finalizing: 0 } },
    ended: { success: 3, failure: 1 },
    durations: { linux: { count: 4, sum: 1500.5, buckets: [1, 2, 1, 0, 0, 0, 0] } },
    errors: { "exit 1": 1 },
  },
  workers: { available: 1, busy: 0, offline: 2 },
};

describe("encoders", () => {
  test("a snapshot as OTLP metrics JSON: lowerCamelCase, temporality as an integer, int64 and times as strings, two resources", () => {
    expect(metricsBody(SNAP, R)).toEqual({
      resourceMetrics: [
        {
          resource: RES("taskbox", "4242"),
          scopeMetrics: [
            {
              scope: { name: "taskbox" },
              metrics: [
                { name: "process.memory.usage", unit: "By", gauge: { dataPoints: [{ timeUnixNano: ns(T0), asInt: "52428800" }] } },
                {
                  name: "process.cpu.time",
                  unit: "s",
                  sum: {
                    aggregationTemporality: 2,
                    isMonotonic: true,
                    dataPoints: [
                      { attributes: [{ key: "cpu.mode", value: { stringValue: "user" } }], startTimeUnixNano: ns(START), timeUnixNano: ns(T0), asDouble: 12.5 },
                      { attributes: [{ key: "cpu.mode", value: { stringValue: "system" } }], startTimeUnixNano: ns(START), timeUnixNano: ns(T0), asInt: "3" },
                    ],
                  },
                },
                { name: "process.uptime", unit: "s", gauge: { dataPoints: [{ timeUnixNano: ns(T0), asInt: "3600" }] } },
                {
                  name: "cicd.pipeline.run.active",
                  unit: "{run}",
                  gauge: {
                    dataPoints: ["pending", "executing", "finalizing"].map((state, i) => ({
                      attributes: [{ key: "cicd.pipeline.name", value: { stringValue: "linux" } }, { key: "cicd.pipeline.run.state", value: { stringValue: state } }],
                      timeUnixNano: ns(T0),
                      asInt: String([2, 1, 0][i]),
                    })),
                  },
                },
                {
                  name: "cicd.pipeline.run.duration",
                  unit: "s",
                  histogram: {
                    aggregationTemporality: 2,
                    dataPoints: [
                      {
                        attributes: [{ key: "cicd.pipeline.name", value: { stringValue: "linux" } }],
                        startTimeUnixNano: ns(START),
                        timeUnixNano: ns(T0),
                        count: "4",
                        sum: 1500.5,
                        bucketCounts: ["1", "2", "1", "0", "0", "0", "0"],
                        explicitBounds: [60, 300, 900, 3600, 21600, 86400],
                      },
                    ],
                  },
                },
                {
                  name: "cicd.pipeline.run.errors",
                  unit: "{error}",
                  sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: [{ attributes: [{ key: "error.type", value: { stringValue: "exit 1" } }], startTimeUnixNano: ns(START), timeUnixNano: ns(T0), asInt: "1" }] },
                },
                {
                  name: "cicd.worker.count",
                  unit: "{worker}",
                  gauge: {
                    dataPoints: ["available", "busy", "offline"].map((state, i) => ({ attributes: [{ key: "cicd.worker.state", value: { stringValue: state } }], timeUnixNano: ns(T0), asInt: String([1, 0, 2][i]) })),
                  },
                },
              ],
            },
          ],
        },
        {
          resource: RES("taskbox-app", "777"),
          scopeMetrics: [
            {
              scope: { name: "taskbox" },
              metrics: [
                { name: "process.memory.usage", unit: "By", gauge: { dataPoints: [{ timeUnixNano: ns(T0 - 20_000), asInt: "104857600" }] } },
                { name: "process.uptime", unit: "s", gauge: { dataPoints: [{ timeUnixNano: ns(T0 - 20_000), asInt: "7200" }] } },
              ],
            },
          ],
        },
      ],
    });
  });

  test("no app while its figures are stale (left out of the snapshot), and no empty metrics", () => {
    const quiet: Snapshot = { ...SNAP, app: undefined, jobs: { active: {}, ended: {}, durations: {}, errors: {} } };
    const b = metricsBody(quiet, R) as { resourceMetrics: { scopeMetrics: { metrics: { name: string }[] }[] }[] };
    expect(b.resourceMetrics).toHaveLength(1);
    expect(b.resourceMetrics[0]!.scopeMetrics[0]!.metrics.map((m) => m.name)).toEqual(["process.memory.usage", "process.cpu.time", "process.uptime", "cicd.worker.count"]);
    // A time past 2^53 ns stays exact as a string.
    expect(JSON.stringify(metricsBody({ ...quiet, at: 4_102_444_800_123 }, R))).toContain('"timeUnixNano":"4102444800123000000"');
  });

  test("log lines in either form: today's text lines, and JSON lines; a line with no time goes with the one before", () => {
    expect(parseLogLine("2026-12-04T09:00:00.000Z taskbox started")).toEqual({ time: T0, level: "info", msg: "taskbox started", attrs: {} });
    expect(parseLogLine('{"time":"2026-12-04T09:00:00.000Z","level":"warn","msg":"disk low","free":3,"vm":"tb-1"}')).toEqual({ time: T0, level: "warn", msg: "disk low", attrs: { free: 3, vm: "tb-1" } });
    expect(parseLogLine('{"time":"2026-12-04T09:00:00.000Z","level":"loud","msg":"x"}')!.level).toBe("info");
    expect(parseLogLine("  at foo (bar.ts:1)")).toBeUndefined();
    expect(parseLogLine("{not json")).toBeUndefined();
    const lines = logLines('2026-12-04T09:00:00.000Z one\n  more of one\n{"time":"2026-12-04T09:00:01.000Z","level":"bug","msg":"two"}\n');
    expect(lines.map((l) => [l.msg, l.level])).toEqual([["one\n  more of one", "info"], ["two", "bug"]]);
  });

  test("logs as OTLP JSON: severity numbers, times as strings, attributes typed", () => {
    const lines = logLines(['{"time":"2026-12-04T09:00:00.000Z","level":"info","msg":"a","n":3,"ok":true,"r":0.5,"o":{"x":1}}', '{"time":"2026-12-04T09:00:00.000Z","level":"warn","msg":"b"}', '{"time":"2026-12-04T09:00:00.000Z","level":"error","msg":"c"}', '{"time":"2026-12-04T09:00:00.000Z","level":"bug","msg":"d"}'].join("\n"));
    expect(logsBody(lines, R, 4242)).toEqual({
      resourceLogs: [
        {
          resource: RES("taskbox", "4242"),
          scopeLogs: [
            {
              scope: { name: "taskbox" },
              logRecords: [
                {
                  timeUnixNano: ns(T0),
                  severityNumber: 9,
                  severityText: "INFO",
                  body: { stringValue: "a" },
                  attributes: [
                    { key: "n", value: { intValue: "3" } },
                    { key: "ok", value: { boolValue: true } },
                    { key: "r", value: { doubleValue: 0.5 } },
                    { key: "o", value: { stringValue: '{"x":1}' } },
                  ],
                },
                { timeUnixNano: ns(T0), severityNumber: 13, severityText: "WARN", body: { stringValue: "b" } },
                { timeUnixNano: ns(T0), severityNumber: 17, severityText: "ERROR", body: { stringValue: "c" } },
                { timeUnixNano: ns(T0), severityNumber: 17, severityText: "BUG", body: { stringValue: "d" } },
              ],
            },
          ],
        },
      ],
    });
  });

  test("every body and attribute is scrubbed as it leaves: tokens, keys and the live secrets known now", () => {
    const gh = `ghp_${"a".repeat(36)}`;
    const jwt = `eyJ${"b".repeat(20)}.${"c".repeat(20)}.${"d".repeat(20)}`;
    const live = "tunnel-secret-123456";
    const pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----";
    const lines = logLines([`2026-12-04T09:00:00.000Z cloned with ${gh} and ${live}`, JSON.stringify({ time: "2026-12-04T09:00:00.000Z", msg: `key ${pem}`, token: jwt, [live]: { nested: gh } })].join("\n"));
    const text = JSON.stringify(logsBody(lines, R, 1, [live]));
    for (const s of [gh, jwt, live, "BEGIN OPENSSH"]) expect(text).not.toContain(s);
    expect(text).toContain("cloned with");
  });

  test("the signal's URL: the base with one slash, then v1/metrics or v1/logs; Retry-After in seconds or as a date, capped", () => {
    expect(signalUrl("http://127.0.0.1:4318", "v1/metrics")).toBe("http://127.0.0.1:4318/v1/metrics");
    expect(signalUrl("https://c.example.net/otlp/", "v1/logs")).toBe("https://c.example.net/otlp/v1/logs");
    expect(retryAfter("3", T0)).toBe(3000);
    expect(retryAfter(new Date(T0 + 7000).toUTCString(), T0)).toBe(7000);
    expect(retryAfter("999999", T0)).toBe(15 * 60_000);
    expect(retryAfter("soon", T0)).toBeUndefined();
    expect(retryAfter(null, T0)).toBeUndefined();
  });
});

// A collector on 127.0.0.1 that answers each request as the test says, and keeps what it got.
type Got = { path: string; type: string | null; body: Record<string, unknown> };
// The sender's tests are test.serial: each waits on real sockets, so none shares its time limit with another.
const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(() => {
  for (const s of servers.splice(0)) s.stop(true);
});
function collector(answer: (n: number, path: string) => Response | Promise<Response> = () => new Response("{}", { headers: { "Content-Type": "application/json" } })) {
  const got: Got[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      got.push({ path, type: req.headers.get("content-type"), body: (await req.json()) as Record<string, unknown> });
      return answer(got.length, path);
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, got };
}

// The fake clock, also keeping each wait the sender asks for.
class WaitClock extends FakeClock {
  waits: number[] = [];
  override sleep(ms: number) {
    this.waits.push(ms);
    return super.sleep(ms);
  }
}

// Real sockets: under a loaded run an answer can take a while, so up to 10 s (the test's limit is 20 s).
const until = async (f: () => boolean) => {
  for (let i = 0; i < 2000 && !f(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(f()).toBe(true);
};

function exporter(o: { endpoint?: string; clock?: FakeClock; fetch?: ExporterDeps["fetch"]; known?: string[] } = {}) {
  const dir = tmp("otlp-");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "agent.log");
  writeFileSync(log, "2026-12-04T08:59:00.000Z before export\n");
  const clock = o.clock ?? new WaitClock();
  let endpoint = o.endpoint;
  const x = new Exporter({
    clock,
    endpoint: () => endpoint,
    snapshot: () => ({ ...SNAP, at: clock.now() }),
    resource: () => R,
    logFile: log,
    known: () => o.known ?? [],
    random: () => 1, // no jitter: each wait is the backoff itself
    ...(o.fetch ? { fetch: o.fetch } : {}),
  });
  return { x, clock: clock as WaitClock, log, set: (e?: string) => void (endpoint = e) };
}

const answer = (status: number, headers: Record<string, string> = {}, body = "{}") => () => new Response(body, { status, headers: { "Content-Type": "application/json", ...headers } });

describe("the sender", () => {
  test.serial("off by default: nothing is sent and nothing kept", async () => {
    const c = collector();
    const e = exporter();
    await e.x.tick();
    expect(c.got).toEqual([]);
    expect(e.x.status).toBeUndefined();
    // On, then off again: what was kept goes.
    e.set(c.url);
    await e.x.tick();
    expect(c.got).toHaveLength(1);
    e.set(undefined);
    await e.x.tick();
    expect(e.x.status).toBeUndefined();
    expect(c.got).toHaveLength(1);
  });

  test.serial("each minute: metrics to v1/metrics as JSON, and the log's new lines (either form) to v1/logs, scrubbed", async () => {
    const c = collector();
    const live = "live-token-abcdef";
    const e = exporter({ endpoint: c.url, known: [live] });
    // The timer is the clock's own, but each tick is run here, so the test waits for the whole send (the answers read
    // too), not for the request to arrive: a clock advanced over a send still in flight would fire its timeout.
    let every = 0;
    const stop = e.x.start((ms) => ((every = ms), () => {}));
    expect(every).toBe(60_000);
    // Written after this process started, before the first tick: sent with it. Lines from before aren't.
    appendFileSync(e.log, "2026-12-04T09:00:10.000Z taskbox started\n");
    await e.clock.advance(60_000);
    await e.x.tick();
    expect(c.got).toHaveLength(2);
    expect(c.got.map((g) => [g.path, g.type])).toEqual([["/v1/metrics", "application/json"], ["/v1/logs", "application/json"]]);
    expect(JSON.stringify(c.got[1]!.body)).toContain("taskbox started");
    expect(e.x.status).toMatchObject({ endpoint: c.url, ok: T0 + 60_000, failures: 0, dropped: 0 });
    // New lines each minute, text and JSON alike.
    appendFileSync(e.log, `2026-12-04T09:01:30.000Z cloned with ${live}\n{"time":"2026-12-04T09:01:31.000Z","level":"warn","msg":"disk low","token":"${live}"}\n`);
    await e.clock.advance(60_000);
    await e.x.tick();
    expect(c.got).toHaveLength(4);
    stop();
    expect(c.got.map((g) => g.path)).toEqual(["/v1/metrics", "/v1/logs", "/v1/metrics", "/v1/logs"]);
    const text = JSON.stringify(c.got[3]!.body);
    expect(text).not.toContain(live);
    expect(text).not.toContain("before export");
    const records = (c.got[3]!.body as { resourceLogs: { scopeLogs: { logRecords: { severityText: string }[] }[] }[] }).resourceLogs[0]!.scopeLogs[0]!.logRecords;
    expect(records.map((r) => r.severityText)).toEqual(["INFO", "WARN"]);
    expect(exportText(e.x.status!)).toMatch(new RegExp(`^health and log to ${c.url}; last sent 2026-12-04 09:02$`));
  });

  for (const code of [408, 429, 502, 503, 504])
    test.serial(`${code} is retried after a backoff, within the 10 s`, async () => {
      const c = collector((n) => (n === 1 ? answer(code)() : answer(200)()));
      const e = exporter({ endpoint: c.url });
      const done = e.x.tick();
      await until(() => e.clock.waits.length === 1);
      expect(e.clock.waits).toEqual([1000]);
      await e.clock.advance(1000);
      await done;
      expect(c.got).toHaveLength(2);
      expect(e.x.status).toMatchObject({ failures: 0, ok: T0 + 1000 });
    });

  for (const code of [400, 401, 403, 404, 413, 500, 501])
    test.serial(`${code} is never retried: one request, counted, and the batch let go`, async () => {
      const c = collector(answer(code, {}, JSON.stringify({ code: 3, message: "bad data" })));
      const e = exporter({ endpoint: c.url });
      await e.x.tick();
      expect(c.got).toHaveLength(1);
      expect(e.x.status).toMatchObject({ failures: 1, failed: { at: T0, why: expect.stringContaining(`answered HTTP ${code}: bad data`) } });
      await e.clock.advance(60_000);
      await e.x.tick();
      expect(c.got).toHaveLength(2); // the next minute's metrics only
    });

  test.serial("a partial success is taken and never retried; what was rejected is said", async () => {
    const c = collector(answer(200, {}, JSON.stringify({ partialSuccess: { rejectedDataPoints: "2", errorMessage: "unknown unit" } })));
    const e = exporter({ endpoint: c.url });
    await e.x.tick();
    expect(c.got).toHaveLength(1);
    expect(e.x.status).toMatchObject({ ok: T0, failures: 1, failed: { why: expect.stringContaining("2 rejected: unknown unit") } });
  });

  test.serial("Retry-After is honoured: waited for within the 10 s, else the batch waits for a later tick", async () => {
    const c = collector((n) => (n === 1 ? answer(429, { "Retry-After": "3" })() : n === 2 ? answer(503, { "Retry-After": "120" })() : answer(200)()));
    const e = exporter({ endpoint: c.url });
    const first = e.x.tick();
    await until(() => e.clock.waits.length === 1);
    expect(e.clock.waits).toEqual([3000]);
    await e.clock.advance(3000);
    await first;
    // The second answer asks for 2 min: past the 10 s, so the batch stays, not sent before then.
    expect(c.got).toHaveLength(2);
    expect(e.x.status).toMatchObject({ failures: 1, failed: { why: expect.stringMatching(/HTTP 503.*tries again in 120 s/) } });
    await e.clock.advance(60_000);
    await e.x.tick();
    expect(c.got).toHaveLength(2);
    await e.clock.advance(60_000);
    await e.x.tick();
    expect(c.got.map((g) => g.path)).toEqual(["/v1/metrics", "/v1/metrics", "/v1/metrics", "/v1/metrics", "/v1/metrics"]); // the held one, then the two minutes since
    expect(e.x.status!.ok).toBe(e.clock.now());
  });

  test.serial("10 s overall: a collector that never answers is given up on, said, and tried again later", async () => {
    const c = collector(() => new Promise<Response>(() => {}));
    const e = exporter({ endpoint: c.url });
    const done = e.x.tick();
    await until(() => c.got.length === 1);
    await e.clock.advance(10_000);
    await done;
    expect(e.x.status).toMatchObject({ failures: 1, failed: { why: expect.stringMatching(/didn't answer within 10 s/) } });
  });

  test.serial("a collector that can't be reached is retried with a growing backoff, then left for later", async () => {
    const c = collector();
    const url = c.url;
    servers.pop()!.stop(true);
    const e = exporter({ endpoint: url });
    const done = e.x.tick();
    for (const n of [1, 2, 3]) {
      await until(() => e.clock.waits.length === n);
      await e.clock.advance(e.clock.waits[n - 1]!);
    }
    await done;
    expect(e.clock.waits).toEqual([1000, 2000, 4000]);
    expect(e.x.status).toMatchObject({ failures: 1, failed: { why: expect.stringMatching(/couldn't reach .*tries again in 8 s/) } });
  });

  test.serial("the buffer is bounded: past it the oldest batches go, and are counted", async () => {
    let calls = 0;
    const e = exporter({ endpoint: "http://127.0.0.1:1", fetch: async () => (calls++, new Response("{}", { status: 503, headers: { "Retry-After": "900" } })) });
    for (let i = 0; i < BUFFER_MAX + 5; i++) {
      await e.x.tick();
      await e.clock.advance(60_000);
    }
    expect(calls).toBe(5); // once each 15 min, as the collector asked: at 0, 15, 30, 45 and 60 min
    expect(e.x.status!.dropped).toBe(5);
    expect(exportText(e.x.status!)).toContain("5 batches dropped while the collector couldn't take them");
  });

  test.serial("a tick never waits on one still sending: the agent's turns go on", async () => {
    const c = collector(() => new Promise<Response>(() => {}));
    const e = exporter({ endpoint: c.url });
    void e.x.tick();
    await until(() => c.got.length === 1);
    const second = e.x.tick(); // collects, sees a send in flight, returns at once
    await second;
    expect(c.got).toHaveLength(1);
    await e.clock.advance(10_000);
  });

  test.serial("in the agent: off until the person sets it; then this Mac's resource, and about shows how it went", async () => {
    const c = collector();
    const a = mac("box", { clock: new FakeClock() });
    await a.agent.start({ loop: false });
    installed(a.agent);
    await a.agent.exporter.tick();
    expect(c.got).toEqual([]);
    expect((await a.agent.about()).telemetry?.export).toBeUndefined();
    expect(a.agent.local({ type: "set-export", endpoint: c.url })).toMatchObject({ ok: false, code: "needs-person" });
    expect(a.agent.local({ type: "set-export", endpoint: c.url }, personYes(a.agent, "set-export", c.url))).toMatchObject({ ok: true });
    await a.agent.exporter.tick();
    expect(c.got).toHaveLength(1);
    const attrs = (c.got[0]!.body as { resourceMetrics: { resource: { attributes: { key: string; value: { stringValue?: string } }[] } }[] }).resourceMetrics[0]!.resource.attributes;
    expect(attrs.find((x) => x.key === "service.instance.id")!.value.stringValue).toBe(a.agent.shell.instance!);
    expect(a.agent.shell.instance).toMatch(/^[0-9a-f-]{36}$/);
    expect((await a.agent.about()).telemetry?.export).toMatchObject({ endpoint: c.url, ok: a.agent.now, failures: 0, dropped: 0 });
    a.agent.local({ type: "set-export" });
    await a.agent.exporter.tick();
    expect(c.got).toHaveLength(1);
    expect((await a.agent.about()).telemetry?.export).toBeUndefined();
  });
});
