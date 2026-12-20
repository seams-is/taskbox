// A machine is named by its device key and a person by their first person key: machine_ or person_ and the first
// 16 bytes of SHA-256 over the key's SSH wire blob, the input of OpenSSH's SHA256: fingerprint (RFC 4253 §6.6).
// Names are only for display: two machines may share one, and a machine whose key changes is another machine.
import { createHash } from "node:crypto";

const hash = (key: string): string => {
  const b64 = key.trim().split(/\s+/)[1];
  return createHash("sha256").update(b64 ? Buffer.from(b64, "base64") : Buffer.from(key, "utf8")).digest().subarray(0, 16).toString("hex");
};
export const machineId = (key: string): string => `machine_${hash(key)}`;
export const personId = (key: string): string => `person_${hash(key)}`;
export const MACHINE_ID = /^machine_[0-9a-f]{32}$/;
export const isMachineId = (v: unknown): v is string => typeof v === "string" && MACHINE_ID.test(v);
