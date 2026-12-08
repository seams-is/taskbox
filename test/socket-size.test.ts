// The local socket's answers arrive whole, however long: a Unix socket's send buffer on macOS is 8 KiB, and
// Bun's write() sends only what fits, so an answer written once and closed at once was cut off there.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ask, CUT_OFF, listen, notAnswering, request } from "../src/shell/socket.ts";

const sizes = [1_000, 9_000, 64_000, 1_000_000];

async function withSocket(handler: Parameters<typeof listen>[2], f: (path: string) => Promise<void>) {
  const dir = mkdtempSync("/tmp/tbz-");
  const path = join(dir, "agent.sock");
  const srv = listen(path, process.getuid!(), handler, () => {});
  try {
    await f(path);
  } finally {
    srv.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the local socket's answers, by size", () => {
  for (const n of sizes)
    test(`an answer of ${n} bytes, written once and closed at once, arrives whole`, async () => {
      await withSocket(
        async (_r, write, end) => {
          write({ ok: true, tail: "x".repeat(n) });
          end();
        },
        async (path) => {
          const a = await ask(path, { op: "log" });
          expect(String(a.tail).length).toBe(n);
        },
      );
    });

  test("a stream of large answers arrives whole and in order", async () => {
    await withSocket(
      async (_r, write) => {
        for (let i = 0; i < 5; i++) write({ n: i, pad: "y".repeat(50_000) });
        return () => {};
      },
      async (path) => {
        const got: number[] = [];
        await request(path, { op: "watch" }, (v) => {
          expect(String(v.pad).length).toBe(50_000);
          got.push(v.n as number);
          return got.length < 5;
        });
        expect(got).toEqual([0, 1, 2, 3, 4]);
      },
    );
  });

  test("an answer cut off is a bug to report, not 'isn't running'", async () => {
    await withSocket(
      async (_r, _write, end) => end(),
      async (path) => {
        const e = await ask(path, { op: "view" }).then(() => undefined, (x: Error) => x);
        expect(e?.message).toBe(CUT_OFF);
        expect(notAnswering(e)).toBe(false);
      },
    );
  });

  test("only a socket nobody listens on is 'not running'", async () => {
    const dir = mkdtempSync("/tmp/tbz-");
    try {
      const e = await ask(join(dir, "none.sock"), { op: "view" }).then(() => undefined, (x: Error) => x);
      expect(notAnswering(e)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
