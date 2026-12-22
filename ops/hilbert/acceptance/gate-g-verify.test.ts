import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { missingEvidence } from "./gate-g-verify.ts";
import { spec, keyId, manifest, signedBytes } from "../bundle/release.ts";
import { checkProperties, limits, poll, services } from "../cutover/units.ts";
import { readProof, proofBytes } from "../cutover/proof.ts";

const hash = "a".repeat(64),
  now = Date.parse("2026-01-02T12:00:00.000Z");
const at = (minutes: number) => new Date(now + minutes * 60000).toISOString();
const all = (value: unknown) =>
  Object.fromEntries(Object.keys(limits).map((u) => [u, value]));
const binding = {
  manifest_sha256: hash,
  host: "synthetic",
  boot: "boot",
  generation: 5,
  snapshot: "20260101T140000000Z",
  unit_hashes: all(hash) as Record<string, string>,
};
function sample() {
  const header = {
    ...binding,
    source: "live",
    fixture: false,
    spec_sha256: spec,
  };
  const owner = {
    ...header,
    accepted: true,
    channel: "telegram",
    ack_at: at(-10),
    update_sha256: hash,
    response_sha256: hash,
  };
  const e: any = {
    ...header,
    deployment: "production-hub",
    observed_at: at(0),
    soak: "complete",
    cache_peak_bytes: 100,
    samples: Array.from({ length: 1441 }, (_, i) => ({
      at: at(i - 1440),
      available_bytes: 768 * 1048576,
      oom: all(0),
      oom_kill: all(0),
      peak_bytes: all(1024),
    })),
    worker_isolation: Object.fromEntries(
      services.map((u) => [u, { denied: true, identity_sha256: hash }]),
    ),
    sandbox: {
      ro_read: true,
      credential: "DENIED",
      write: "DENIED",
      egress: "DENIED",
      unknown: "DENIED",
      child_tools: "DENIED",
      child_code: "HUB_EXEC_DISABLED",
      child_peak_bytes: 20 * 1048576,
      transcript_sha256: hash,
    },
    sb: {
      dark: "SB_UNAVAILABLE",
      dark_at: at(-1500),
      bad_update: "SB_STALE",
      last_good_query: true,
      stale_at: at(-600),
      concurrent: true,
      reloaded_at: at(-500),
      before: "20260101T130000000Z",
      after: binding.snapshot,
      inflight_generation: "20260101T130000000Z",
      new_query_generation: binding.snapshot,
      reload_sha256: hash,
    },
    telegram: {
      bot: "@hilbert_ai_bot",
      transport: "telegram",
      origin: "owner",
      at: at(-30),
      responses: 1,
      update_sha256: hash,
      response_sha256: hash,
      search_mode: "fts_bm25",
      known_hit: true,
      snapshot_age_s: 140,
      unavailable_truthful: true,
      duplicates: 0,
      conflicts_409: 0,
      max_inflight: 1,
      pending_preserved: true,
      restart_at: at(-70),
      offset_before: 325,
      first_offset_after: 325,
      restart_continuity: true,
    },
    worker: {
      load_state: "masked",
      persistent: true,
      empty_cgroup: true,
      credential_removed: true,
      revoked_generation: 4,
      mask_receipt_sha256: hash,
    },
    reverse: {
      bot_return: "ACTIVE",
      budget_ok: true,
      overlap: 0,
      source_fenced: true,
      latest_ledger: true,
      receipt_sha256: hash,
      release_sha256: hash,
    },
  };
  return { e, owner };
}
const cases: [string, (e: any, o: any) => void, RegExp][] = [
  ["pending soak", (e) => (e.soak = "pending"), /24h/],
  ["short window", (e) => e.samples.shift(), /24h/],
  ["sampling gap", (e) => e.samples.splice(200, 3), /gaps/],
  ["future samples", (e) => (e.samples.at(-1).at = at(1)), /24h/],
  ["missing soak", (e) => delete e.samples, /24h/],
  [
    "missing owner acknowledgement",
    (_, o) => delete o.accepted,
    /owner acknowledgement/,
  ],
  [
    "wrong canary binding",
    (_, o) => (o.update_sha256 = "f".repeat(64)),
    /owner acknowledgement/,
  ],
  ["fixture only", (e) => (e.fixture = true), /live hub/],
  ["fixture owner", (_, o) => (o.source = "fixture"), /owner acknowledgement/],
  [
    "manifest drift",
    (e) => (e.manifest_sha256 = "b".repeat(64)),
    /release binding/,
  ],
  ["OOM event", (e) => e.samples[700].oom[poll]++, /OOM/],
  ["low reserve", (e) => e.samples[222].available_bytes--, /MemAvailable/],
  [
    "unbounded helper",
    (e) => (e.sandbox.child_peak_bytes = 33554433),
    /sandbox/,
  ],
  ["egress allowed", (e) => (e.sandbox.egress = "OK"), /sandbox/],
  ["no stale proof", (e) => delete e.sb.bad_update, /SB_STALE/],
  ["no unavailable proof", (e) => delete e.sb.dark, /SB_UNAVAILABLE/],
  [
    "wrong serving generation",
    (e) => (e.sb.inflight_generation = e.sb.after),
    /concurrent/,
  ],
  [
    "replay after restart",
    (e) => e.telegram.first_offset_after--,
    /continuity/,
  ],
  ["409 conflict", (e) => e.telegram.conflicts_409++, /409/],
  ["no worker fence", (e) => delete e.worker, /mask/],
  ["no reverse", (e) => delete e.reverse, /reverse/],
  ["missing isolation", (e) => delete e.worker_isolation[poll], /isolation/],
];
for (const [name, change, reason] of cases)
  test("Gate G rejects " + name, () => {
    const { e, owner } = sample();
    assert.deepEqual(missingEvidence(e, owner, binding, now), []);
    change(e, owner);
    assert.match(missingEvidence(e, owner, binding, now).join(";"), reason);
  });
test("effective property drift, restart exceptions and slice limits are mandatory", () => {
  const p = {
    LoadState: "loaded",
    ActiveState: "active",
    MemoryAccounting: "yes",
    MemoryHigh: String(144 * 1048576),
    MemoryMax: String(176 * 1048576),
    MemorySwapMax: "0",
    Slice: "hilbert.slice",
    OOMPolicy: "stop",
    NoNewPrivileges: "yes",
    KillMode: "control-group",
    Restart: "on-failure",
    RestartUSec: "5s",
    StartLimitIntervalUSec: "5min",
    StartLimitBurst: "3",
    UMask: "0077",
    TimeoutStopUSec: "45s",
    RestartPreventExitStatus: "75 76",
  };
  assert.deepEqual(checkProperties(poll, p), []);
  for (const k of Object.keys(p))
    assert.deepEqual(checkProperties(poll, { ...p, [k]: "invalid" }), [k]);
});
test("rejects a modified release and cross-purpose or modified owner signature", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519"),
    pin = join(dir, "pub");
  writeFileSync(pin, publicKey.export({ format: "pem", type: "spki" }));
  const m: any = {
    schema_version: 1,
    release_id: "test",
    node_version: process.version,
    abi_version: "137",
    arch: "linux/amd64",
    source_shas: {
      hilbert_agent: hash.slice(0, 40),
      personal_intel: hash.slice(0, 40),
    },
    lockfile_sha256: hash,
    artifacts: { "release.tar": hash, "files.json": hash },
    key_id: keyId(publicKey),
    spec_sha256: spec,
  };
  m.signature = sign(null, signedBytes(m), privateKey).toString("base64");
  const write = () =>
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(m));
  write();
  manifest(dir, pin);
  m.release_id = "changed";
  write();
  assert.throws(() => manifest(dir, pin));
  const { owner } = sample(),
    file = join(dir, "owner.json"),
    signature = sign(null, proofBytes("owner-ack", owner), privateKey).toString(
      "base64",
    );
  writeFileSync(file, JSON.stringify({ payload: owner, signature }));
  readProof(file, "owner-ack", pin);
  assert.throws(() => readProof(file, "gate-observations", pin));
  writeFileSync(
    file,
    JSON.stringify({ payload: { ...owner, ack_at: at(-2) }, signature }),
  );
  assert.throws(() => readProof(file, "owner-ack", pin));
});
test("even complete fixture JSON cannot issue a live receipt; no content echoed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gate-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { e, owner } = sample();
  e.raw = "never-print-this";
  writeFileSync(join(dir, "observations.json"), JSON.stringify(e));
  writeFileSync(join(dir, "owner.json"), JSON.stringify(owner));
  const r = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "gate-g-verify.ts"), dir],
    { env: { HOME: dir, PATH: "/usr/bin:/bin" }, encoding: "utf8" },
  );
  assert.equal(r.status, 1);
  assert.doesNotMatch(
    r.stdout + r.stderr,
    /LIVE CUTOVER VERIFIED|never-print-this/,
  );
  const result = JSON.parse(r.stdout);
  assert.ok(
    result.missing.some((s: string) => s.includes("signed production")),
  );
  assert.equal(result.signature, undefined);
});
