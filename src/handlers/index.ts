// Every file of agent-spool request handlers, by static import so the engine compiles to one binary. A package adds src/handlers/<package>.ts exporting `handlers` and one line below.
import type { HandlerFile } from "../core/dispatch.ts";
import * as availability from "./availability.ts";
import * as connect from "./connect.ts";
import * as diagnose from "./diagnose.ts";
import * as keys from "./keys.ts";
import * as op from "./op.ts";
import * as poll from "./poll.ts";
import * as settings from "./settings.ts";
import * as update from "./update.ts";
import * as workspace from "./workspace.ts";

export const handlerFiles: readonly HandlerFile[] = [
  { file: "availability.ts", handlers: availability.handlers },
  { file: "connect.ts", handlers: connect.handlers },
  { file: "diagnose.ts", handlers: diagnose.handlers },
  { file: "keys.ts", handlers: keys.handlers },
  { file: "op.ts", handlers: op.handlers },
  { file: "poll.ts", handlers: poll.handlers },
  { file: "settings.ts", handlers: settings.handlers },
  { file: "update.ts", handlers: update.handlers },
  { file: "workspace.ts", handlers: workspace.handlers },
];
