// The engine's own data files, read in when it is built, so the compiled engine carries its own copies
// and reads nothing from disk about itself. Run from the source tree, these are the same files. A test
import signers from "../../signers/allowed_signers" with { type: "text" };
import root from "../../signers/root_key" with { type: "text" };
import versions from "../../versions.json" with { type: "text" };

const files = {
  "signers/allowed_signers": signers,
  "signers/root_key": root,
  "versions.json": versions as unknown as string, // the pins: Tart's download, by hash
};
export const EMBEDDED: { readonly [P in keyof typeof files]: string } = files;
