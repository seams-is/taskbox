// Text from a job or another Mac, made safe to show: colour codes dropped, and every other control character,
// bidi override and zero-width character written out as \uXXXX, so it can't move the cursor, set the clipboard
// or a window's title, make a link, or reorder or hide what's shown. Tabs and newlines stay. The CLI prints
// every line through it, a job's log lines go in through it, and the app does the same (app/Sources/Plain.swift).
// It changes nothing twice, and keeps JSON valid: a string's \uXXXX means the same character.
const COLOUR = /\x1b\[[0-9;:]*m/g;
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

export const plain = (t: string): string => t.replace(COLOUR, "").replace(UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
