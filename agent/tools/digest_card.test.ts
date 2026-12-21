import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionAuthContext } from "eve";
import {
  GROUP_ALLOWED_TOOLS,
  GUEST_DM_ALLOWED_TOOLS,
  SANDBOX_OWNER_ALLOWED_TOOLS,
} from "../lib/hilbert-scope.ts";
import digestCard from "./digest_card.ts";

const input = {
  title: "Утро",
  kicker: "Коротко",
  dateLabel: "Вторник",
  sections: [
    { heading: "Обзор", items: [{ headline: "Тема", takeaway: "Суть" }] },
  ],
};

void test("digest_card denies missing authority and sandbox, accepts a verified cron and honors abort", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "digest-tool-"));
  const original = process.env;
  process.env = {
    HILBERT_ENABLED: "1",
    ASSISTANT_VAULT_DIR: root,
    ASSISTANT_DATA_DIR: root,
  };
  t.after(() => {
    process.env = original;
    rmSync(root, { recursive: true, force: true });
  });
  const run = (auth: SessionAuthContext) =>
    digestCard.execute(input, {
      abortSignal: AbortSignal.abort(),
      session: { id: "s", turn: { id: "t" }, auth },
    });
  const denied = { ok: false, error: "unauthorized_scope" };
  assert.deepEqual(await run({ current: null, initiator: null }), denied);
  for (const allowed of [
    GROUP_ALLOWED_TOOLS,
    GUEST_DM_ALLOWED_TOOLS,
    SANDBOX_OWNER_ALLOWED_TOOLS,
  ])
    assert.ok(!allowed.has("digest_card"));
  const cron: SessionAuthContext = {
    initiator: null,
    current: {
      authenticator: "iva-bearer",
      principalId: "iva-internal-client",
      principalType: "service",
      attributes: { iva_turn: "reminder" },
    },
  };
  assert.deepEqual(await run(cron), { ok: false, error: "aborted" });
  process.env.HILBERT_SANDBOX_DISABLE_HOST_TOOLS = "1";
  assert.deepEqual(await run(cron), denied);
  assert.deepEqual(readdirSync(root), []);
});
