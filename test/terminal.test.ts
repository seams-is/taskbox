// A child that reads the terminal (sudo's password) gets every keystroke: this process's reader lets go while it runs (src/terminal.ts).
import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { terminal } from "../src/terminal.ts";

// A terminal as the kernel has it: each byte typed goes to one reader only. This process gets it while its
// stdin is flowing; otherwise it waits for the child.
function fakeTty() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, rawCalls: [] as boolean[] });
  (stdin as unknown as { setRawMode(on: boolean): void }).setRawMode = (on: boolean) => (stdin.rawCalls.push(on), (stdin.isRaw = on));
  const ours: string[] = [];
  const forChild: string[] = [];
  const type = async (text: string) => {
    for (const ch of text) {
      if (stdin.readableFlowing === true) (ours.push(ch), stdin.write(ch));
      else forChild.push(ch);
      await new Promise((r) => setTimeout(r, 1));
    }
  };
  // The child: reads the terminal until a newline.
  const child = async (typed: string) => {
    await type(typed);
    return forChild.splice(0).join("");
  };
  return { stdin, ours, type, child };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe("handing the terminal to a child", () => {
  test("after a question, the child gets every byte of the password and the question's reader none", async () => {
    const f = fakeTty();
    const t = terminal(f.stdin, () => {});
    const answer = t.ask("Type yes: ");
    await tick();
    await f.type("yes\n");
    expect(await answer).toBe("yes");
    const before = f.ours.length;
    expect(await t.hand(() => f.child("hunter2\n"))).toBe("hunter2\n");
    expect(f.ours.length).toBe(before);
    // The reader comes back for the next question.
    const next = t.ask("Again: ");
    await tick();
    await f.type("ok\n");
    expect(await next).toBe("ok");
  });

  test("while raw keys are read, the child gets every byte, raw mode is off for it, and the keys come back after", async () => {
    const f = fakeTty();
    const t = terminal(f.stdin, () => {});
    const keys = t.keys();
    expect(f.stdin.isRaw).toBe(true);
    let rawForChild: boolean | undefined;
    const got = await t.hand(async () => ((rawForChild = f.stdin.isRaw), f.child("pksdpofka\n")));
    expect(got).toBe("pksdpofka\n");
    expect(rawForChild).toBe(false);
    expect(f.ours).toEqual([]);
    expect(f.stdin.isRaw).toBe(true);
    const k = keys.next();
    await f.type("q");
    expect((await k).value).toBe("q");
    await keys.return?.();
    expect(f.stdin.isRaw).toBe(false);
  });

  test("a child run with nothing reading leaves the terminal paused after", async () => {
    const f = fakeTty();
    const t = terminal(f.stdin, () => {});
    expect(t.handSync(() => 7)).toBe(7);
    expect(f.stdin.readableFlowing).not.toBe(true);
  });

  test("piped answers are kept between questions, and input that has ended answers no", async () => {
    const stdin = new PassThrough();
    const t = terminal(stdin, () => {});
    stdin.end("yes\nno\n");
    expect(await t.ask("a: ")).toBe("yes");
    expect(await t.ask("b: ")).toBe("no");
    expect(await t.ask("c: ")).toBe("");
    expect(await t.ask("d: ")).toBe("");
  });
});
