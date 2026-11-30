// No imports, so the command line and the asking side read it without loading the guard's code.
export const WORD_MAX = 3000; // under the spool's 4 KB with a request's other fields
export const SIGNED_WORD = /^[A-Za-z0-9_-]{1,2800}\.[A-Za-z0-9_-]{1,2800}$/;
export const isSignedWord = (v: unknown): v is string => typeof v === "string" && v.length <= WORD_MAX && SIGNED_WORD.test(v);
export const SIGNED = "signed";
export const NONCE = "nonce";
// The asker counts this into its wait.
export const HANDLER_MS = 30_000;
