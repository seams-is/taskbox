// Public downloads (Tart, Workshop's own releases) from GitHub with no token. Every download is capped and
// has a time limit; nothing here is trusted until its pin or signature is checked.
import { type Clock, realClock } from "./clock.ts";
import { say } from "../copy/copy.ts";

export type Fetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal; redirect: "follow" | "error" }) => Promise<Response>;

export type Got<T> = { ok: true; value: T } | { ok: false; why: "offline" | "not-found" | "refused" | "too-big" | "odd" | "off-channel" };

const HEADERS = { Accept: "application/vnd.github+json", "User-Agent": "workshop", "X-GitHub-Api-Version": "2022-11-28" };

export async function readBodyCapped(res: Response, limit: number, chunk: (b: Uint8Array) => void, tooBig: () => Error): Promise<void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    total += value.length;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw tooBig();
    }
    chunk(value);
  }
}

async function capped(r: Response, max: number): Promise<Uint8Array | undefined> {
  if (Number(r.headers.get("content-length") ?? "0") > max) return undefined;
  const chunks: Uint8Array[] = [];
  const over = new Error(say("fetch.too-big"));
  try {
    await readBodyCapped(r, max, (b) => chunks.push(b), () => over);
  } catch (e) {
    if (e === over) return undefined;
    throw e;
  }
  return new Uint8Array(Buffer.concat(chunks));
}

export async function get(fetch: Fetch, url: string, max: number, limitMs: number, clock: Pick<Clock, "timeout"> = realClock): Promise<Got<Uint8Array>> {
  let r: Response;
  try {
    r = await fetch(url, { headers: HEADERS, signal: clock.timeout(limitMs), redirect: "follow" });
  } catch {
    return { ok: false, why: "offline" };
  }
  if (r.status === 404) return { ok: false, why: "not-found" };
  if (r.status !== 200) return { ok: false, why: "refused" };
  try {
    const body = await capped(r, max);
    return body ? { ok: true, value: body } : { ok: false, why: "too-big" };
  } catch {
    return { ok: false, why: "offline" };
  }
}

