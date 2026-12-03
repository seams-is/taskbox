import { BUG, isBug } from "../bug.ts";
import type { BoxCtx, CommandSpec } from "../command.ts";
import { cli, setup } from "../copy/index.ts";

export const REPO_SHAPE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

export async function install(c: BoxCtx): Promise<number> {
  const { join } = await import("node:path");
  const { CANT_REACH, cantReach, install: run, Stop } = await import("../install.ts");
  const { Log } = await import("../log.ts");
  const { stateNow } = await import("../ops.ts");
  const { footer } = await import("../state.ts");
  const { say, ask, tty } = c;
  const p = c.p;
  const guest = c.opts["guest-test"] === true;
  if (c.uid !== 0 || typeof c.opts.bootstrap !== "string" || typeof c.opts.settings !== "string") {
    say(setup.installNeedsScript);
    return 1;
  }
  const owner = c.env.SUDO_USER;
  if (!owner || owner === "root") {
    say(setup.installNeedsAdminUser);
    return 1;
  }
  const log = new Log();
  try {
    await run({ sys: c.deps.sys("/var/root"), paths: p, log, say, ask, chown: c.chown, owner, ownerHome: join("/Users", owner), workRoot: "/private/var/tmp", release: c.opts.bootstrap, settingsRepo: c.opts.settings, guestTest: guest, tty });
  } catch (e) {
    const offline = !(e instanceof Stop) && cantReach(e);
    const why = e instanceof Stop ? e.message : offline ? CANT_REACH : log.redact((e as Error).message);
    say(why);
    const next = isBug(why) ? setup.installNextBug : (e instanceof Stop && e.owner) || offline ? setup.installNextStepThenAgain : e instanceof Stop && /You typed/.test(why) ? setup.installNextNothing : BUG;
    for (const l of footer(await stateNow(c.ops), setup.installFooterNot, next)) say(l);
    return 1;
  }
  for (const l of footer(await stateNow(c.ops), setup.installFooterDone, guest ? setup.installNextGuestTest : setup.installNextLogIn(c.S))) say(l);
  return 0;
}

export const commands: CommandSpec[] = [
  {
    path: ["install"],
    summary: cli.summaryInstall,
    who: ["admin"],
    internal: true,
    options: [{ name: "--bootstrap", value: "FOLDER" }, { name: "--settings", value: "ORG/REPO", check: (v) => REPO_SHAPE.test(v) }, { name: "--guest-test" }],
    namesFrom: (c) => (typeof c.opts.bootstrap === "string" ? c.opts.bootstrap : undefined),
    run: (c) => install(c),
  },
];
