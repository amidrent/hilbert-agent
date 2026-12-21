import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { SessionAuthContext } from "eve";
import {
  buildHilbertScope,
  GROUP_ALLOWED_TOOLS,
  GUEST_DM_ALLOWED_TOOLS,
  SANDBOX_OWNER_ALLOWED_TOOLS,
  scopeAuthAttributes,
} from "../lib/hilbert-scope.ts";
import tool from "./tracked_repos.ts";

const cron: SessionAuthContext = {
  initiator: null,
  current: {
    authenticator: "iva-bearer",
    principalId: "iva-internal-client",
    principalType: "service",
    attributes: { iva_turn: "reminder" },
  },
};

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "tracked-tool-"));
  const original = process.env;
  process.env = {
    OWNER_USER_ID: "1",
    HILBERT_ENABLED: "1",
    ASSISTANT_DATA_DIR: root,
    ASSISTANT_VAULT_DIR: root,
  };
  t.after(() => {
    process.env = original;
    rmSync(root, { recursive: true, force: true });
  });
  const owner: SessionAuthContext = {
    initiator: null,
    current: {
      authenticator: "telegram-webhook",
      principalType: "user",
      issuer: "telegram",
      principalId: "telegram:1",
      attributes: {
        ...scopeAuthAttributes(buildHilbertScope("owner", "1", "1")),
        user_id: "1",
        chat_id: "1",
        chat_type: "private",
      },
    },
  };
  const run = (input: Parameters<typeof tool.execute>[0], auth = owner) =>
    tool.execute(input, {
      session: { id: "s", turn: { id: "t" }, auth },
      abortSignal: new AbortController().signal,
    });
  return { root, run };
}

void test("owner DM maintains the list; cron checks only its snapshot and gets DATA_ONLY GitHub responses", async (t) => {
  const { run } = fixture(t);
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", (url: string) => {
    urls.push(url);
    return Promise.resolve(
      url.endsWith("/releases.atom")
        ? new Response("<feed/>")
        : Response.json({ items: [] }),
    );
  });
  const repo = "example/agent";
  assert.ok((await run({ action: "add", repo, note: "first" })).ok);
  const list = await run({ action: "list" }, cron);
  assert.ok(list.ok && "repos" in list);
  assert.equal(list.repos.length, 11);
  assert.deepEqual(list.repos.at(-1), { repo, note: "first" });
  assert.equal(urls.length, 0);
  const checked = await run({ action: "check_releases", sinceDays: 3 }, cron);
  assert.ok(checked.ok && "releases" in checked);
  assert.deepEqual(checked.releases, []);
  assert.equal(checked.trust_level, "DATA_ONLY");
  assert.equal(urls.length, 11);
  assert.ok(urls.includes(`https://github.com/${repo}/releases.atom`));
  const weekly = await run({ action: "weekly_stars", days: 7, limit: 5 }, cron);
  assert.ok(weekly.ok && "repos" in weekly);
  assert.equal(weekly.trust_level, "DATA_ONLY");
  assert.match(
    urls.at(-1)!,
    /^https:\/\/api\.github\.com\/search\/repositories\?/u,
  );
  const removed = await run({ action: "remove", repo });
  assert.ok(removed.ok && "repos" in removed);
  assert.equal(removed.repos.length, 10);
});

void test("authority and input validation precede both disk and network", async (t) => {
  const { root, run } = fixture(t);
  const request = t.mock.method(globalThis, "fetch", () =>
    assert.fail("unexpected HTTP request"),
  );
  for (const allowed of [
    GROUP_ALLOWED_TOOLS,
    GUEST_DM_ALLOWED_TOOLS,
    SANDBOX_OWNER_ALLOWED_TOOLS,
  ])
    assert.ok(!allowed.has("tracked_repos"));
  for (const action of [
    "list",
    "add",
    "remove",
    "check_releases",
    "weekly_stars",
  ] as const) {
    assert.deepEqual(
      await run(
        { action, repo: "example/tool" },
        { current: null, initiator: null },
      ),
      { ok: false, error: "unauthorized_scope" },
    );
    assert.ok(!(await run({ action, repo: "example/.." })).ok);
  }
  assert.ok(!(await run({ action: "remove" })).ok);
  assert.ok(!(await run({ action: "weekly_stars", limit: 0 })).ok);
  assert.ok(!(await run({ action: "check_releases", sinceDays: -1 })).ok);
  process.env.HILBERT_SANDBOX_DISABLE_HOST_TOOLS = "1";
  assert.deepEqual(await run({ action: "list" }, cron), {
    ok: false,
    error: "unauthorized_scope",
  });
  assert.deepEqual(readdirSync(root), []);
  assert.equal(request.mock.callCount(), 0);
});
