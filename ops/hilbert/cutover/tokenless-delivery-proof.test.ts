import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { spec } from "../bundle/release.ts";

const cli = join(import.meta.dirname, "tokenless-delivery-proof.ts");

test("isolated receipt is canonical, self-verifiable, bound to the candidate and excludes inherited credentials", (t) => {
  const dir = mkdtempSync("/tmp/proof-check-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "receipt.json");
  execFileSync(process.execPath, [cli, file], {
    env: { PATH: process.env.PATH, TELEGRAM_BOT_TOKEN: "1:inherited", TELEGRAM_WIDGETS: "never" },
    timeout: 30_000,
  });
  const raw = readFileSync(file, "utf8");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(raw, /inherited|\/bot\d+|Bearer |\/tmp\//);
  const parsed = JSON.parse(raw);
  const { receipt_sha256, ...payload } = parsed;
  assert.equal(payload.schema, "hilbert-tokenless-delivery-proof/v1");
  assert.equal(payload.source, "isolated");
  assert.equal(payload.spec_sha256, spec);
  assert.equal(payload.git_head, execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim());
  assert.equal(payload.core_has_bot_token, false);
  assert.equal(payload.live_outbound_traffic, false);
  assert.equal(payload.all_passed, true);
  assert.ok(Object.values(payload.checks).every((value) => value === true));
  for (const key of [
    "uncertain_held",
    "success_journal_clean",
    "rejection_journal_clean",
    "redacted",
    "unauthenticated_denied",
    "unauthorized_chat",
    "registry_closed",
    "denied_getUpdates",
    "denied_setWebhook",
    "no_denied_upstream",
  ])
    assert.equal(payload.checks[key], true, key);
  for (const obj of [parsed, payload.checks]) assert.deepEqual(Object.keys(obj), Object.keys(obj).sort());
  assert.equal(raw, JSON.stringify(parsed) + "\n");
  assert.match(receipt_sha256, /^[a-f0-9]{64}$/);
  assert.equal(receipt_sha256, createHash("sha256").update(JSON.stringify(payload)).digest("hex"));
});

test("a failed invariant exits nonzero and emits no receipt", () => {
  // Disable the loopback transport before the CLI captures fetch.
  const result = spawnSync(
    process.execPath,
    ["--import", "data:text/javascript,globalThis.fetch=async()=>Response.error()", cli],
    {
      env: { PATH: process.env.PATH },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /receipt_sha256/);
  assert.match(result.stderr, /failed check|isolated proof failed/);
});
