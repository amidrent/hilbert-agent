import "../../scripts/lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RouteHandlerArgs } from "eve/channels";
import {
  allTelegramBotTokens,
  configuredTelegramBots,
  resolvePrimaryTelegramBotId,
} from "../../packages/telegram-bots/index.ts";
import { activeTelegramBotToken } from "./telegram-bot-context.ts";
import { colleagueBotIdOfTurn } from "./eve-auth.ts";

const env = {
  HILBERT_HUB_MODE: "1",
  HILBERT_PRIMARY_BOT_ID: "777001",
  TELEGRAM_WEBHOOK_SECRET_TOKEN: "fixture",
  TELEGRAM_BOT_USERNAME: "@fixture_bot",
};

test("hub public identity is primary for auth, never a usable credential", () => {
  assert.deepEqual(configuredTelegramBots(env), [
    { botId: "777001", token: "", username: "fixture_bot", isPrimary: true },
  ]);
  assert.deepEqual(allTelegramBotTokens(env), []);
  assert.throws(() => activeTelegramBotToken(env), /required/);
  assert.equal(resolvePrimaryTelegramBotId({ ...env, HILBERT_HUB_MODE: "0" }), null);
  assert.equal(resolvePrimaryTelegramBotId({ ...env, HILBERT_PRIMARY_BOT_ID: "01" }), null);
  assert.equal(resolvePrimaryTelegramBotId({ ...env, TELEGRAM_BOT_TOKEN: "2:fixture" }), "2");
  const current = { authenticator: "telegram-webhook", attributes: { bot_id: "777001" } };
  assert.equal(colleagueBotIdOfTurn({ session: { auth: { current } } }, env), null);
});

test("tokenless acceptance deduplicates the authenticated primary ledger with or without a bot header", async (t) => {
  const { handleAcceptedTelegramWebhook } = await import("./telegram-acceptance.ts");
  const dir = mkdtempSync(join(tmpdir(), "hub-accepted-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const completedUpdatesFile = join(dir, "completed.json");
  writeFileSync(completedUpdatesFile, JSON.stringify({ botId: "777001", updates: [12] }));
  for (const id of ["777001", "", "777002"]) {
    const request = new Request("http://localhost/", {
      method: "POST",
      headers: {
        "x-telegram-bot-api-secret-token": "fixture",
        ...(id && { "x-iva-telegram-bot-id": id }),
      },
      body: JSON.stringify({ update_id: 12 }),
    });
    const res = await handleAcceptedTelegramWebhook(
      () => assert.fail("unexpected dispatch"),
      request,
      {} as RouteHandlerArgs<unknown>,
      { env, completedUpdatesFile },
    );
    assert.equal(res.status, id === "777002" ? 404 : 204);
  }
});
