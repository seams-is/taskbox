// A dev build (app/build.sh, KIND dev, the default without IDENTITY) is its own app: bundle ID
// is.seams.taskbox.dev, agent is.seams.taskbox.dev.agent and folders named taskbox-dev. So it never registers
// over the installed app, is never found in its place, and never shares its state. app/build.sh compiles the
// dev engine with --define TASKBOX_DEV=true; a release, and bun in a checkout, leave it undefined.
declare const TASKBOX_DEV: boolean | undefined;
export const DEV = typeof TASKBOX_DEV !== "undefined" && TASKBOX_DEV === true;
// The folder name under Application Support and Logs.
export const NAME = DEV ? "taskbox-dev" : "taskbox";
