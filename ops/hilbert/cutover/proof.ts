import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync, lstatSync } from "node:fs";
import { requireOK, readJSON, spec } from "../bundle/release.ts";

export const sha = (bytes: string | Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
export const machine = () => readFileSync("/etc/machine-id", "utf8").trim();
export const boot = () =>
  readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
export const hex = (v: unknown) =>
  typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export const natural = (v: unknown) =>
  Number.isSafeInteger(v) && Number(v) >= 0;
export function utc(v: unknown) {
  if (
    typeof v !== "string" ||
    !Number.isFinite(Date.parse(v)) ||
    new Date(v).toISOString() !== v
  )
    return NaN;
  return Date.parse(v);
}
export function fresh(v: unknown, ms: number, now = Date.now()) {
  const time = utc(v);
  return time <= now && now - time <= ms;
}
export function proofBytes(kind: string, payload: unknown) {
  return Buffer.from(`hilbert-${kind}-v1\n${JSON.stringify(payload)}`);
}
export function readProof(path: string, kind: string, keyPath: string) {
  const { payload, signature } = readJSON(path);
  const pub = createPublicKey(readFileSync(keyPath));
  requireOK(
    pub.asymmetricKeyType === "ed25519" &&
      typeof signature === "string" &&
      verify(
        null,
        proofBytes(kind, payload),
        pub,
        Buffer.from(signature, "base64"),
      ),
    "untrusted " + kind,
  );
  requireOK(
    payload?.source === "live" &&
      payload.spec_sha256 === spec &&
      payload.fixture === false,
    "non-live " + kind,
  );
  return payload;
}
export function pin(role: "brain" | "operator" | "owner" | "release" | "gate") {
  const file = `/etc/hilbert/${role}.pub`;
  for (const path of ["/etc/hilbert", file]) {
    const s = lstatSync(path);
    requireOK(
      s.uid === 0 && !(s.mode & 0o022) && !s.isSymbolicLink(),
      "unsafe trust anchor",
    );
  }
  return file;
}
export type Binding = { bot_id: string; generation: number; host: string };
// T20 owner-socket observation signed by the brain, not a local CLI flag or an
// expiry-based lease. A stale observation blocks handoff; it never clears ACTIVE.
export function activeReturn(p: any, b: Binding, now = Date.now()): string {
  requireOK(
    p?.budget_ok === true &&
      natural(p.remaining_seconds) &&
      p.remaining_seconds > 0 &&
      p.cap_reached === false,
    "CAP_BLOCKED",
  );
  requireOK(
    p.version === 1 &&
      fresh(p.observed_at, 90000, now) &&
      p.gates_closed === true &&
      p.mirror_ack === true &&
      p.worker_ready === true &&
      p.active_jobs === 0 &&
      p.pending_power === false &&
      p.maintenance_frozen === true,
    "BOT_RETURN_NOT_READY",
  );
  const r = p.bot_return;
  requireOK(
    r?.state === "ACTIVE" &&
      typeof r.id === "string" &&
      /^[A-Za-z0-9_-]{1,128}$/.test(r.id) &&
      r.host === b.host &&
      r.bot_id === b.bot_id &&
      r.generation === b.generation &&
      hex(r.owner_receipt) &&
      typeof r.reason === "string" &&
      r.reason.trim() &&
      utc(r.since_utc) <= utc(p.observed_at) &&
      utc(r.review_due_utc) > now,
    "BOT_RETURN_INVALID",
  );
  return r.id;
}
export function returnReceipt(b: Binding) {
  return activeReturn(
    readProof("/etc/hilbert/bot-return.json", "bot-return", pin("brain")),
    b,
  );
}
