// A dev build (app/build.sh, KIND dev, the default without IDENTITY) is its own app: bundle ID
// is.seams.workshop.dev, agent is.seams.workshop.dev.agent and folders named workshop-dev. So it never registers
// over the installed app, is never found in its place, and never shares its state. app/build.sh compiles the
// dev engine with --define WORKSHOP_DEV=true; a release, and bun in a checkout, leave it undefined.
declare const WORKSHOP_DEV: boolean | undefined;
export const DEV = typeof WORKSHOP_DEV !== "undefined" && WORKSHOP_DEV === true;
// The folder name under Application Support and Logs.
export const NAME = DEV ? "workshop-dev" : "workshop";
