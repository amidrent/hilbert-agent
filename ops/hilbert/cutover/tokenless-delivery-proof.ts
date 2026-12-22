#!/usr/bin/env node
import "../../../scripts/lib/ts-esm-hooks.ts";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import type { RouteHandlerArgs, Session } from "eve/channels";
import type { TelegramChannelState } from "eve/channels/telegram";
import { spec } from "../bundle/release.ts";
import { sha } from "./proof.ts";

function canonical(value: unknown) {
  return JSON.stringify(value, (_, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
}

async function prove(root: string) {
  const checks: Record<string, boolean> = {};
  function check(name: string, passed: boolean) {
    checks[name] = passed;
    if (!passed) throw new Error(`failed check: ${name}`);
  }
  const socketPath = join(root, "poll/delivery.sock");
  const tokenFile = join(root, "delivery.token");
  const data = join(root, "data"),
    vault = join(root, "vault");
  mkdirSync(join(data, "run-status.d"), { recursive: true, mode: 0o700 });
  mkdirSync(vault, { mode: 0o700 });
  const botId = "777001",
    owner = "42";
  const botToken = `${botId}:${randomBytes(24).toString("hex")}`;
  const bearer = randomBytes(32).toString("hex");
  const secret = randomBytes(16).toString("hex");
  writeFileSync(tokenFile, bearer, { mode: 0o600 });
  // CLI process only. Do not import the channel until all state and credentials
  // have been isolated; authored modules snapshot env at initialization.
  process.env = {
    PATH: process.env.PATH,
    HOME: root,
    IVA_ENV_FILE: join(root, "empty.env"),
    ASSISTANT_DATA_DIR: data,
    ASSISTANT_VAULT_DIR: vault,
    IVA_LOCK_DIR: join(data, "locks"),
    HILBERT_ENABLED: "1",
    HILBERT_HUB_MODE: "1",
    HILBERT_PRIMARY_BOT_ID: botId,
    HILBERT_TELEGRAM_DELIVERY_SOCKET: socketPath,
    HILBERT_TELEGRAM_DELIVERY_TOKEN_FILE: tokenFile,
    TELEGRAM_WEBHOOK_SECRET_TOKEN: secret,
    OWNER_USER_ID: owner,
    TELEGRAM_ALLOWED_USER_IDS: owner,
    TELEGRAM_WIDGETS: "auto",
    HILBERT_STATUS_REACTIONS: "0",
  };
  const coreHasToken = () => Object.hasOwn(process.env, "TELEGRAM_BOT_TOKEN");
  check("core_token_absent", !coreHasToken());
  const calls: string[] = [];
  let external = 0;
  let refusalStatus = 0;
  const fake = createServer(async (req, res) => {
    const url = req.url ?? "";
    if (url === `/file/bot${botToken}/docs/local.txt`) {
      calls.push("download");
      return res.end("isolated bytes");
    }
    const prefix = `/bot${botToken}/`;
    if (!url.startsWith(prefix) || req.method !== "POST") return res.writeHead(404).end();
    const method = url.slice(prefix.length);
    calls.push(method);
    const body = JSON.parse(await text(req));
    if (body.text === "disconnect") return req.socket.destroy();
    if (refusalStatus && (method === "sendRichMessage" || method === "sendWidget")) {
      res.statusCode = refusalStatus;
      return res.end(JSON.stringify({ ok: false, description: "fixture refusal" }));
    }
    if (body.text === "reject" || body.text === "uncertain") {
      res.statusCode = body.text === "reject" ? 400 : 500;
      return res.end(JSON.stringify({ ok: false, description: `fixture ${botToken}`, nested: [bearer] }));
    }
    const result =
      method === "getFile"
        ? {
            file_path: body.file_id === "invalid" ? "../outside" : "docs/local.txt",
            file_size: body.file_id === "large" ? 21 * 1024 * 1024 : 14,
          }
        : { message_id: 7 };
    res.end(JSON.stringify({ ok: true, result }));
  });
  await new Promise<void>((resolve, reject) => {
    fake.once("error", reject);
    fake.listen(0, "127.0.0.1", resolve);
  });
  const address = fake.address();
  if (!address || typeof address === "string") throw new Error("loopback unavailable");
  const apiBaseUrl = `http://127.0.0.1:${address.port}`;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (new URL(input instanceof Request ? input.url : input).origin !== apiBaseUrl) {
      external++;
      throw new Error("non-fixture traffic blocked");
    }
    return realFetch(input, { ...init, redirect: "error" });
  };
  let relay: { close(): Promise<void> } | undefined;
  try {
    const { startPollDeliveryServer, liveDeliveryGrant } = await import("../poll-delivery/server.ts");
    const { createHubDeliveryTransport } = await import("../poll-delivery/client.ts");
    const { TelegramSendJournal } = await import("../poll-fence/pending-sends.ts");
    const { writeConflictLatch } = await import("../poll-fence/latch.ts");
    const { createTelegramChannel, outboxTransport, statusTransport } =
      await import("../../../agent/channels/telegram.ts");
    const { sendThroughOutbox } = await import("../../../agent/lib/outbox.ts");
    const { setTelegramReaction } = await import("../../../agent/lib/telegram-reactions.ts");
    const { closeTelegramAcceptedTyping } = await import("../../../agent/lib/telegram-draft.ts");
    const { addTelegramQueueReceipt, TELEGRAM_ACCEPTANCE_ROUTE } =
      await import("../../../agent/lib/telegram-acceptance-wire.ts");
    const { activeTelegramBotToken } = await import("../../../agent/lib/telegram-bot-context.ts");
    const { allTelegramBotTokens } = await import("../../../packages/telegram-bots/index.ts");
    let denied = false;
    try {
      activeTelegramBotToken();
    } catch {
      denied = true;
    }
    check("no_resolvable_bot_token", denied && allTelegramBotTokens().length === 0);
    const grantFile = join(root, "grant.json"),
      latchFile = join(root, "latch.json");
    const grant = {
      version: 1,
      bot_id: botId,
      host_id: "isolated",
      generation: 1,
      issued_at: new Date().toISOString(),
    };
    const publish = (value: unknown) => writeFileSync(grantFile, JSON.stringify(value), { mode: 0o600 });
    publish(grant);
    const identity = { grantFile, latchFile, botId, hostId: grant.host_id, generation: grant.generation };
    const sendJournal = new TelegramSendJournal(join(data, "telegram-poll-pending-sends.json"));
    const channel = createTelegramChannel();
    const client = createHubDeliveryTransport()!;
    const session: Session = {
      id: "isolated",
      cancel: async () => ({ status: "cancelled" }),
      respond: unexpected,
      reset: unexpected,
    };
    function unexpected(): never {
      throw new Error("unexpected channel operation");
    }
    let turns = 0;
    let state: TelegramChannelState = {
      chatId: owner,
      chatType: "private",
      conversationId: null,
      messageThreadId: null,
    };
    const handle = () => channel.adapter.createAdapterContext({ state, session }).telegram;
    const unavailable = (error: unknown) =>
      error instanceof Error && error.message === "TELEGRAM_DELIVERY_UNAVAILABLE";
    check(
      "dark_stage_closed",
      (await handle()
        .post("dark")
        .then(() => false, unavailable)) && calls.length === 0,
    );
    check(
      "missing_config_closed",
      await createHubDeliveryTransport({ HILBERT_HUB_MODE: "1" })!
        .downloadFile("dark")
        .then(() => false, unavailable),
    );
    let frozen = false;
    relay = await startPollDeliveryServer({
      socketPath,
      tokenFile,
      botToken,
      apiBaseUrl,
      sendJournal,
      isDeliveryAllowed: () => !frozen && liveDeliveryGrant(identity),
    });
    check(
      "private_socket",
      lstatSync(socketPath).isSocket() && (lstatSync(socketPath).mode & 0o777) === 0o600,
    );
    const route = channel.routes.find(
      (r) => r.transport !== "websocket" && r.path === TELEGRAM_ACCEPTANCE_ROUTE,
    );
    if (!route || route.transport === "websocket") throw new Error("missing webhook");
    const args: RouteHandlerArgs<TelegramChannelState> = {
      from: () => ({
        send: async (_, opts) => {
          if (!opts?.state) return unexpected();
          state = opts.state;
          turns++;
          return session;
        },
        respond: unexpected,
        clear: unexpected,
        reset: unexpected,
        compact: unexpected,
        cancel: session.cancel,
      }),
      attachSession: () => session,
      resolveSession: async () => undefined,
      waitUntil: unexpected,
    };
    const update = addTelegramQueueReceipt({
      update_id: 11,
      message: {
        message_id: 7,
        date: 1750000000,
        chat: { id: Number(owner), type: "private" },
        from: { id: Number(owner), is_bot: false },
        document: { file_name: "local.txt", file_id: "local", mime_type: "text/plain" },
      },
    });
    const ingress = (id: string) =>
      route.handler(
        new Request(`http://127.0.0.1${route.path}`, {
          method: "POST",
          body: JSON.stringify(update),
          headers: {
            "content-type": "application/json",
            "x-telegram-bot-api-secret-token": secret,
            "x-iva-telegram-bot-id": id,
          },
        }),
        args,
      );
    check("unknown_bot_denied", (await ingress("2")).status === 404);
    check("primary_webhook", (await ingress(botId)).ok && turns === 1);
    const tg = handle();
    closeTelegramAcceptedTyping(tg);
    check(
      "deduplicated",
      (await ingress(botId)).ok &&
        turns === 1 &&
        JSON.parse(readFileSync(join(data, "completed-updates.json"), "utf8")).botId === botId,
    );
    check("media_via_relay", calls.includes("download"));
    const out = outboxTransport(tg, "auto");
    check("html", (await out.sendHtml("<b>local</b>")).ok);
    check("plain", (await out.sendPlain("plain")).ok);
    check("rich", (await out.sendRich!("rich")).ok);
    check("widget", (await out.sendWidget!("<div>test</div>", "test")).ok);
    const status = statusTransport(tg);
    check(
      "status",
      (await status.send("status", "html")).ok &&
        (await status.edit(7, "edit", "plain")).ok &&
        (await status.remove(7)).ok,
    );
    check("reaction", await setTelegramReaction(tg, "7", "👍"));
    check("callback", (await tg.answerCallbackQuery({ callbackQueryId: "local" })).ok);
    check("markup", (await tg.editMessageReplyMarkup({ messageId: 7 })).ok);
    check("edit", (await tg.editMessageText({ messageId: 7, text: "changed" })).ok);
    await tg.startTyping();
    check("draft", (await tg.request("sendRichMessageDraft", { chat_id: owner, draft_id: 3 })).ok);
    check("get_file", (await tg.request("getFile", { file_id: "local" })).ok);
    const file = await client.downloadFile("local");
    check(
      "download_bytes",
      !!file && "bytes" in file && Buffer.from(file.bytes).toString() === "isolated bytes",
    );
    const large = await client.downloadFile("large");
    check("oversize_file_denied", !!large && "tooBig" in large);
    check("invalid_path_denied", (await client.downloadFile("invalid")) === null);
    for (const method of [
      "sendMessage",
      "editMessageText",
      "editMessageReplyMarkup",
      "deleteMessage",
      "sendChatAction",
      "answerCallbackQuery",
      "setMessageReaction",
      "sendRichMessage",
      "sendRichMessageDraft",
      "sendWidget",
      "getFile",
    ])
      check(`upstream_${method}`, calls.includes(method));
    check("success_journal_clean", (await sendJournal.snapshot()).sends.length === 0);
    const send = (text: string) => tg.request("sendMessage", { chat_id: owner, text });
    const rejected = await send("reject");
    const serialized = JSON.stringify(rejected);
    check(
      "redacted",
      serialized.includes("[REDACTED]") && !serialized.includes(botToken) && !serialized.includes(bearer),
    );
    check(
      "rejection_journal_clean",
      rejected.status === 400 && (await sendJournal.snapshot()).sends.length === 0,
    );
    const ambiguous = await out.sendHtml("uncertain");
    check("no_ambiguous_retry", !ambiguous.ok && !ambiguous.retryPlain && ambiguous.stop === true);
    check("uncertain_held", (await sendJournal.snapshot()).sends[0]?.status === "uncertain");
    check(
      "disconnect_held",
      (await send("disconnect")).status === 502 &&
        (await sendJournal.snapshot()).sends[1]?.status === "uncertain",
    );
    // Include a second part: a stop must suppress both fallback and the rest of the reply.
    const widget = "```tg-widget caption\n<div>test</div>\n```";
    for (const [kind, method, message] of [
      ["rich", "sendRichMessage", `isolated rich\n${widget}`],
      ["widget", "sendWidget", `${widget}\ntrailing text`],
    ]) {
      for (const code of [500, 429, 401, 403]) {
        refusalStatus = code;
        const start = calls.length;
        const held = (await sendJournal.snapshot()).sends.length;
        const result = await sendThroughOutbox(message, outboxTransport(tg, "auto"), {
          alwaysRich: kind === "rich",
        });
        const sends = (await sendJournal.snapshot()).sends;
        check(
          code === 500 ? `no_ambiguous_${kind}_fallback` : `no_${kind}_fallback_${code}`,
          !result.ok &&
            result.delivered === 0 &&
            result.error.includes(`${method} ${code}`) &&
            calls.length === start + 1 &&
            calls[start] === method &&
            (code === 500
              ? sends.length === held + 1 && sends[held].status === "uncertain"
              : sends.length === held),
        );
      }
    }
    refusalStatus = 0;
    const before = calls.length;
    for (const method of [
      "getUpdates",
      "getWebhookInfo",
      "setWebhook",
      "deleteWebhook",
      "logOut",
      "close",
      "unknown",
    ])
      check(`denied_${method}`, (await tg.request(method, { chat_id: owner })).status === 403);
    check("unauthorized_chat", (await tg.request("sendMessage", { chat_id: 99 })).status === 403);
    check("invalid_chat", (await tg.request("sendMessage", { chat_id: "042" })).status === 403);
    writeFileSync(join(data, "hilbert-access.json"), "{broken");
    check("registry_closed", (await send("blocked")).status === 403);
    rmSync(join(data, "hilbert-access.json"));
    const probe = (payload: string, auth = bearer, path = "/v1/telegram/call", method = "POST") =>
      new Promise<number>((resolve, reject) => {
        const req = request(
          { socketPath, method, path, headers: auth ? { authorization: `Bearer ${auth}` } : {} },
          (res) => {
            res.resume();
            resolve(res.statusCode!);
          },
        );
        req.on("error", reject).end(payload);
      });
    check("unauthenticated_denied", (await probe("{}", "")) === 401);
    check("wrong_bearer_denied", (await probe("{}", "wrong")) === 401);
    check("unknown_route_denied", (await probe("{}", bearer, "/not-found")) === 404);
    check("non_post_denied", (await probe("", bearer, "/v1/telegram/call", "GET")) === 405);
    check("overflow_denied", (await probe("x".repeat(256 * 1024 + 1))) === 413);
    check("invalid_json_denied", (await probe("{")) === 400);
    check("invalid_callback_denied", (await tg.request("answerCallbackQuery", {})).status === 400);
    check("invalid_file_id_denied", (await tg.request("getFile", { file_id: "bad id" })).status === 400);
    frozen = true;
    check("freeze_denied", (await send("blocked")).status === 503);
    frozen = false;
    publish({ schema: "iva-poll-ownership-grant-revoked/v1", revoked_at: grant.issued_at });
    check("revocation_denied", (await send("blocked")).status === 503);
    publish({ ...grant, generation: 2 });
    check("generation_pinned", (await send("blocked")).status === 503);
    publish(grant);
    await writeConflictLatch(latchFile, { ...grant, reason: "fixture", kind: "conflict" });
    check("conflict_denied", (await send("blocked")).status === 503);
    await relay.close();
    check("closed_denied", await send("blocked").then(() => false, unavailable));
    check("no_denied_upstream", before === calls.length);
    check("loopback_only", external === 0 && calls.length > 0);
    check("still_tokenless", !coreHasToken());
  } finally {
    await relay?.close();
    fake.closeAllConnections();
    await new Promise<void>((resolve) => fake.close(() => resolve()));
    globalThis.fetch = realFetch;
  }
  const payload = {
    schema: "hilbert-tokenless-delivery-proof/v1",
    source: "isolated",
    live_outbound_traffic: external !== 0,
    spec_sha256: spec,
    git_head: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: import.meta.dirname,
      encoding: "utf8",
    }).trim(),
    core_has_bot_token: coreHasToken(),
    checks,
    all_passed: Object.values(checks).every(Boolean),
  };
  return canonical({ ...payload, receipt_sha256: sha(canonical(payload)) }) + "\n";
}

if (import.meta.main) {
  const root = mkdtempSync("/tmp/hilbert-delivery-");
  try {
    const receipt = await prove(root);
    if (process.argv[2]) writeFileSync(process.argv[2], receipt, { mode: 0o600 });
    else process.stdout.write(receipt);
  } catch (error) {
    const message =
      error instanceof Error && /^failed check: \w+$/.test(error.message)
        ? error.message
        : "isolated proof failed";
    console.error(message);
    process.exitCode = 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
