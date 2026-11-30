// Text from the box is data. Control, format, bidirectional, tag and separator characters are taken out
// before it reaches the terminal or Claude; spaces are squeezed and the line is cut short.
const UNSAFE = new RegExp("[\\p{Cc}\\p{Cf}\\u2028\\u2029\\uFFF9-\\uFFFB\\uD800-\\uDFFF]+", "gu");

export function scrub(v: unknown, max = 200): string {
  if (typeof v !== "string") return "";
  return v.replace(UNSAFE, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
