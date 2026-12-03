import { readConfig } from "./home.ts";
import { controller } from "../copy/index.ts";
import type { Deps, Stop } from "./reach.ts";
import type { Status } from "./schema.ts";
import type { Paired } from "./home.ts";
import { footer, header, type Screen } from "./screens.ts";

export function pairedNames(d: Deps): string[] {
  const r = readConfig(d.home);
  return r.ok ? r.config.boxes.map((b) => b.name) : [];
}

export function stopScreen(d: Deps, s: Stop, names: string[] | string | null = pairedNames(d)): Screen {
  return { lines: [header(names, d.version), s.stop, ...footer(controller.stopNotReached, controller.stopNothingChanged, s.next)], code: 1 };
}

export interface BoxStatus {
  box: Paired;
  status?: Status;
  stop?: Stop;
  at: number;
}
