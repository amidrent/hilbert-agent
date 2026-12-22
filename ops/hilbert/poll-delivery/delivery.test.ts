import "../../../scripts/lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { callTelegramApi } from "eve/channels/telegram";
import { barrier } from "../cutover/barrier.ts";
import { TelegramSendJournal } from "../poll-fence/pending-sends.ts";
import { createHubDeliveryTransport, createPollDeliveryClient } from "./client.ts";
import {
  ALLOWED_DELIVERY_METHODS,
  DELIVERY_FILE_PATH,
  DELIVERY_RPC_PATH,
  deliveryTimeoutMs,
  MAX_DELIVERY_FILE_BYTES,
  MAX_DELIVERY_REQUEST_BYTES,
  readDeliveryTokenFile,
  validateSocketPath,
} from "./protocol.ts";
import { startPollDeliveryServer } from "./server.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync("/tmp/delivery-");
  const data = join(root, "hilbert-prod/data");
  for (const path of [data, join(root, "hilbert-prod/vault"), join(root, "hilbert-hq")])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  const socketPath = join(root, "poll/tg.sock"),
    tokenFile = join(root, "bearer");
  const token = randomBytes(32).toString("hex"),
    botToken = `777001:${randomBytes(32).toString("hex")}`;
  writeFileSync(tokenFile, token + "\n", { mode: 0o600 });
  const env = {
    ASSISTANT_DATA_DIR: data,
    OWNER_USER_ID: "1",
    TELEGRAM_ALLOWED_USER_IDS: "1,2",
    TELEGRAM_ALLOWED_GROUP_IDS: "-3",
  };
  const sendJournal = new TelegramSendJournal(join(data, "telegram-poll-pending-sends.json"));
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  let allowed = true;
  let respond: (method: string, signal: AbortSignal) => Response | Promise<Response> = (method) =>
    Response.json({ ok: true, result: method === "getFile" ? { file_path: "docs/ok.txt" } : true });
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const prefix = `https://api.telegram.org/bot${botToken}/`;
    const method = input.startsWith(prefix) ? input.slice(prefix.length) : "download";
    calls.push({ method, body: JSON.parse(String(init.body ?? "{}")) });
    return respond(method, init.signal!);
  });
  let server: Awaited<ReturnType<typeof startPollDeliveryServer>> | undefined;
  const start = async (overrides: Partial<Parameters<typeof startPollDeliveryServer>[0]> = {}) => {
    server = await startPollDeliveryServer({
      socketPath,
      tokenFile,
      botToken,
      sendJournal,
      env,
      isDeliveryAllowed: () => allowed,
      ...overrides,
    });
    return server;
  };
  t.after(async () => {
    await server?.close();
    rmSync(root, { recursive: true, force: true });
  });
  function raw(
    payload: unknown,
    path = DELIVERY_RPC_PATH,
    method = "POST",
    auth: string | null = `Bearer ${token}`,
  ) {
    return new Promise<{ status: number; body: string; headers: string }>((resolve, reject) => {
      const req = request(
        { socketPath, method, path, agent: false, headers: auth ? { authorization: auth } : {} },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("error", reject);
          res.on("end", () =>
            resolve({
              status: res.statusCode!,
              body: Buffer.concat(chunks).toString(),
              headers: JSON.stringify(res.headers),
            }),
          );
        },
      );
      req.on("error", reject);
      req.end(typeof payload === "string" ? payload : JSON.stringify(payload));
    });
  }
  const client = createPollDeliveryClient({ socketPath, tokenFile });
  return {
    root,
    data,
    socketPath,
    tokenFile,
    botToken,
    token,
    start,
    client,
    calls,
    sendJournal,
    raw,
    reply: (fn: typeof respond) => {
      respond = fn;
    },
    freeze: () => {
      allowed = false;
    },
  };
}

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const message = { method: "sendMessage", body: { chat_id: 1, text: "test" } };

test("transport precedes credentials, strips undefined fields, forwards signal and applies method budgets", async () => {
  const signal = new AbortController().signal;
  const res = await callTelegramApi({
    method: "custom",
    body: { a: undefined, b: false },
    signal,
    botToken: () => assert.fail("resolved token"),
    fetch: () => assert.fail("direct HTTP"),
    transport: async (input) => {
      assert.deepEqual(input, { method: "custom", body: { b: false }, signal });
      return { status: 400, ok: false, body: "rejected" };
    },
  });
  assert.equal(res.status, 400);
  assert.deepEqual(
    ["sendMessage", "sendRichMessageDraft", "sendChatAction", "setMessageReaction"].map(deliveryTimeoutMs),
    [30_000, 10_000, 10_000, 5_000],
  );
});

test("tokenless Core: primary webhook, media, outbox HTML/plain/rich/widget, status, reactions, dark and live fences", () => {
  const receipt = JSON.parse(
    execFileSync(process.execPath, [join(import.meta.dirname, "../cutover/tokenless-delivery-proof.ts")], {
      encoding: "utf8",
      env: { PATH: process.env.PATH },
      timeout: 30_000,
    }),
  );
  for (const key of [
    "primary_webhook",
    "deduplicated",
    "media_via_relay",
    "html",
    "plain",
    "rich",
    "widget",
    "status",
    "reaction",
    "dark_stage_closed",
    "revocation_denied",
    "generation_pinned",
    "conflict_denied",
    "freeze_denied",
    "closed_denied",
    "loopback_only",
  ])
    assert.equal(receipt.checks[key], true, key);
  // The isolated CLI runs sendThroughOutbox against a real relay and counts loopback calls.
  for (const kind of ["rich", "widget"]) {
    assert.equal(receipt.checks[`no_ambiguous_${kind}_fallback`], true);
    for (const status of [429, 401, 403]) {
      const key = `no_${kind}_fallback_${status}`;
      assert.equal(receipt.checks[key], true, key);
    }
  }
  assert.equal(receipt.core_has_bot_token, false);
  assert.equal(receipt.live_outbound_traffic, false);
});

test("all and only scoped Bot API methods reach upstream; mutations are pending before fetch", async (t) => {
  const f = fixture(t);
  await f.start();
  const expected = [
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
  ];
  assert.deepEqual(ALLOWED_DELIVERY_METHODS, new Set(expected));
  const pending: string[][] = [];
  f.reply(async (method) => {
    pending.push((await f.sendJournal.snapshot()).sends.map((s) => s.method));
    return Response.json({ ok: true, result: method === "getFile" ? { file_path: "docs/file.txt" } : true });
  });
  for (const method of expected) {
    const body =
      method === "getFile"
        ? { file_id: "abc" }
        : method === "answerCallbackQuery"
          ? { callback_query_id: "abc" }
          : { chat_id: "1" };
    assert.equal((await f.client.transport({ method, body })).status, 200, method);
    assert.deepEqual(pending.at(-1), ["getFile", "sendChatAction"].includes(method) ? [] : [method]);
  }
  assert.deepEqual((await f.sendJournal.snapshot()).sends, []);
  for (const method of [
    "getUpdates",
    "setWebhook",
    "deleteWebhook",
    "getWebhookInfo",
    "logOut",
    "close",
    "madeUp",
    "constructor",
  ]) {
    const result = await f.raw({ ...message, method });
    assert.equal(result.status, 403);
    assert.match(result.body, /METHOD_FORBIDDEN/);
  }
  assert.deepEqual(
    f.calls.map((c) => c.method),
    expected,
  );
});

test("chat scope re-reads revocations, rejects malformed ids, alternate targets and corrupt registry even for owner", async (t) => {
  const f = fixture(t);
  await f.start();
  const call = (chat_id: unknown, extra = {}) =>
    f.raw({ method: "editMessageText", body: { chat_id, ...extra } });
  for (const id of [1, "2", -3]) assert.equal((await call(id)).status, 200);
  for (const id of [4, -1, 0, "01", " 1", "1\n", "-0", "@x", "1".repeat(25), 1.2, [1], undefined, null, {}]) {
    const result = await call(id);
    assert.equal(result.status, 403);
    assert.match(result.body, /CHAT_FORBIDDEN/);
  }
  assert.equal((await call(1, { inline_message_id: "other" })).status, 403);
  const file = join(f.data, "hilbert-access.json");
  writeFileSync(
    file,
    JSON.stringify({ version: 1, guests: {}, groups: {}, revokedGuests: { 2: { revokedAt: "now" } } }),
  );
  assert.equal((await call(2)).status, 403);
  assert.equal((await call(1)).status, 200);
  writeFileSync(file, "{");
  for (const id of [1, 2, -3]) assert.equal((await call(id)).status, 403);
  assert.equal(f.calls.length, 4);
});

test("reply_parameters cannot target a forbidden or malformed chat, including after revocation", async (t) => {
  const f = fixture(t);
  let revoke = false;
  await f.start({
    isDeliveryAllowed: async () => {
      if (revoke && (await f.sendJournal.snapshot()).sends.length) {
        writeFileSync(
          join(f.data, "hilbert-access.json"),
          JSON.stringify({ version: 1, guests: {}, groups: {}, revokedGuests: { 2: { revokedAt: "now" } } }),
        );
      }
      return true;
    },
  });
  const reply = (chat_id: unknown) =>
    f.raw({ ...message, body: { ...message.body, reply_parameters: { message_id: 7, chat_id } } });
  for (const id of [undefined, "2", -3]) assert.equal((await reply(id)).status, 200);
  for (const id of [99, null, "01", [], {}, "@other"]) {
    const result = await reply(id);
    assert.equal(result.status, 403);
    assert.equal(JSON.parse(result.body).description, "CHAT_FORBIDDEN");
  }
  revoke = true;
  assert.equal((await reply(2)).status, 403);
  assert.equal(f.calls.length, 3);
  assert.deepEqual((await f.sendJournal.snapshot()).sends, []);
});

test("strict route, method, bearer, request size, JSON and identifier validation before dispatch", async (t) => {
  const f = fixture(t);
  await f.start();
  for (const auth of [null, "Bearer wrong", `Basic ${f.token}`])
    assert.equal((await f.raw(message, DELIVERY_RPC_PATH, "POST", auth)).status, 401);
  assert.equal((await f.raw("", DELIVERY_RPC_PATH, "GET")).status, 405);
  assert.equal((await f.raw(message, DELIVERY_RPC_PATH + "?extra")).status, 404);
  assert.equal((await f.raw("x".repeat(MAX_DELIVERY_REQUEST_BYTES + 1))).status, 413);
  for (const payload of ["{", [], {}, { ...message, unexpected: 1 }, { ...message, body: [] }, { method: 1 }])
    assert.equal((await f.raw(payload)).status, 400);
  for (const file_id of [1, "", "x y", "a\u0000", "a".repeat(257)]) {
    assert.equal((await f.raw({ file_id }, DELIVERY_FILE_PATH)).status, 400);
    assert.equal((await f.raw({ method: "getFile", body: { file_id } })).status, 400);
  }
  assert.equal((await f.raw({ file_id: "id", path: "x" }, DELIVERY_FILE_PATH)).status, 400);
  for (const callback_query_id of [undefined, "", 22, "a".repeat(257)])
    assert.equal((await f.raw({ method: "answerCallbackQuery", body: { callback_query_id } })).status, 400);
  assert.equal(f.calls.length, 0);
});

test("safe paths, owner-only socket and token permissions, replacements survive close", async (t) => {
  const f = fixture(t);
  for (const path of ["relative", "/tmp/../bad", "/" + "ю".repeat(50)])
    assert.throws(() => validateSocketPath(path));
  const dir = join(f.root, "poll");
  symlinkSync(f.root, dir);
  await assert.rejects(f.start(), /directory/);
  unlinkSync(dir);
  mkdirSync(dir);
  chmodSync(dir, 0o755);
  await assert.rejects(f.start(), /directory/);
  chmodSync(dir, 0o700);
  symlinkSync(f.tokenFile, f.socketPath);
  await assert.rejects(f.start(), /socket target/);
  await assert.rejects(readDeliveryTokenFile(f.socketPath));
  assert.ok(lstatSync(f.socketPath).isSymbolicLink());
  unlinkSync(f.socketPath);
  writeFileSync(f.socketPath, "keep");
  await assert.rejects(f.start(), /socket target/);
  assert.equal(readFileSync(f.socketPath, "utf8"), "keep");
  unlinkSync(f.socketPath);
  chmodSync(f.tokenFile, 0o644);
  await assert.rejects(f.start());
  chmodSync(f.tokenFile, 0o600);
  writeFileSync(f.tokenFile, "  ");
  await assert.rejects(f.start());
  writeFileSync(f.tokenFile, f.token);
  const server = await f.start();
  assert.equal(lstatSync(f.socketPath).mode & 0o777, 0o600);
  unlinkSync(f.socketPath);
  writeFileSync(f.socketPath, "replacement");
  await server.close();
  assert.equal(readFileSync(f.socketPath, "utf8"), "replacement");
});

test("token cache refreshes after rotation; invalid config, cancellation, freeze and shutdown never fall back", async (t) => {
  const f = fixture(t);
  const server = await f.start();
  assert.equal((await f.client.transport(message)).status, 200);
  writeFileSync(f.tokenFile + ".next", randomBytes(32).toString("hex"), { mode: 0o600 });
  renameSync(f.tokenFile + ".next", f.tokenFile);
  assert.equal((await f.client.transport(message)).status, 401);
  writeFileSync(f.tokenFile, f.token);
  const signal = AbortSignal.abort();
  await assert.rejects(f.client.transport({ ...message, signal }), { name: "AbortError" });
  assert.equal(createHubDeliveryTransport({}), null);
  for (const env of [
    { HILBERT_HUB_MODE: "1" },
    { HILBERT_TELEGRAM_DELIVERY_SOCKET: "bad" },
    { HILBERT_TELEGRAM_DELIVERY_SOCKET: f.socketPath, HILBERT_TELEGRAM_DELIVERY_TOKEN_FILE: "bad" },
  ]) {
    const hub = createHubDeliveryTransport(env)!;
    await assert.rejects(hub.transport(message), /TELEGRAM_DELIVERY_UNAVAILABLE/);
    await assert.rejects(hub.downloadFile("file"), /TELEGRAM_DELIVERY_UNAVAILABLE/);
  }
  f.freeze();
  assert.equal((await f.client.transport(message)).status, 503);
  await server.close();
  assert.equal(existsSync(f.socketPath), false);
  await assert.rejects(f.client.transport(message), /TELEGRAM_DELIVERY_UNAVAILABLE/);
  assert.equal(f.calls.length, 1);
});

test("file download validates Telegram paths and enforces 20 MiB on actual stream, not just metadata", async (t) => {
  const f = fixture(t);
  await f.start();
  const file = () => f.client.downloadFile("abc");
  for (const file_path of ["/abs", "../etc", "a/../b", "x?y", "x#z", "x\n", "x\\y", "%2e%2e/x"]) {
    f.reply(() => Response.json({ ok: true, result: { file_path } }));
    assert.equal(await file(), null);
  }
  assert.ok(f.calls.every((c) => c.method === "getFile"));
  f.reply(() => Response.json({ description: "Bad Request: file is too big" }, { status: 400 }));
  assert.deepEqual(await file(), { tooBig: true });
  const metadata = () => Response.json({ ok: true, result: { file_path: "docs/local.txt" } });
  f.reply((method) => (method === "getFile" ? metadata() : new Response(Uint8Array.of(0, 1, 255))));
  assert.deepEqual(await file(), { bytes: Uint8Array.of(0, 1, 255).buffer });
  let emitted = 0;
  f.reply((method) =>
    method === "getFile"
      ? metadata()
      : new Response(
          new ReadableStream({
            pull(controller) {
              const chunk = new Uint8Array(64 * 1024);
              controller.enqueue(chunk);
              emitted += chunk.length;
              if (emitted > MAX_DELIVERY_FILE_BYTES * 2) controller.close();
            },
          }),
        ),
  );
  assert.deepEqual(await file(), { tooBig: true });
  assert.ok(emitted > MAX_DELIVERY_FILE_BYTES && emitted < MAX_DELIVERY_FILE_BYTES * 2);
});

test("Poll rejects a concurrent file before getFile; Core queues files and cancels waiters", async (t) => {
  const f = fixture(t);
  await f.start();
  const started = latch();
  const release = latch();
  f.reply(async (method) => {
    if (method === "getFile") {
      started.resolve();
      await release.promise;
      return Response.json({ ok: true, result: { file_path: "docs/local.txt" } });
    }
    return new Response(Uint8Array.of(0, 1, 255));
  });
  const first = f.client.downloadFile("first");
  await started.promise;
  const cancel = new AbortController();
  const aborted = f.client.downloadFile("cancelled", cancel.signal);
  const second = createPollDeliveryClient({ socketPath: f.socketPath, tokenFile: f.tokenFile })
    .downloadFile("second");
  try {
    cancel.abort();
    await assert.rejects(aborted, { name: "AbortError" });
    const busy = await f.raw({ file_id: "busy" }, DELIVERY_FILE_PATH);
    assert.equal(busy.status, 503);
    assert.deepEqual(JSON.parse(busy.body), { ok: false, error_code: 503, description: "download busy" });
    assert.deepEqual(f.calls.map((c) => c.method), ["getFile"]);
  } finally {
    release.resolve();
  }
  for (const result of await Promise.all([first, second])) {
    assert.ok(result && "bytes" in result && result.bytes instanceof ArrayBuffer);
    assert.deepEqual(new Uint8Array(result.bytes), Uint8Array.of(0, 1, 255));
  }
  assert.deepEqual(f.calls.map((c) => c.body.file_id), ["first", undefined, "second", undefined]);
});

test("Core returns exact declared and chunked bytes without concat or slice and rejects bad lengths", async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.root, "poll"), { mode: 0o700 });
  let length: number | undefined;
  const server = createServer((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/octet-stream");
    res.setHeader("connection", "close");
    if (length !== undefined) res.setHeader("content-length", length);
    if (length === 0) return res.end();
    if (length === 2) return res.end(Uint8Array.of(0, 1, 255));
    res.write(Uint8Array.of(0, 1));
    setImmediate(() => res.end(Uint8Array.of(255)));
  });
  server.listen(f.socketPath);
  await once(server, "listening");
  t.after(() => server.close());
  chmodSync(f.socketPath, 0o600);
  const concat = t.mock.method(Buffer, "concat");
  const slice = t.mock.method(ArrayBuffer.prototype, "slice");
  for (length of [3, undefined, 0]) {
    const result = await f.client.downloadFile("file");
    assert.ok(result && "bytes" in result && result.bytes instanceof ArrayBuffer);
    assert.deepEqual(new Uint8Array(result.bytes), length === 0 ? new Uint8Array() : Uint8Array.of(0, 1, 255));
  }
  assert.equal(concat.mock.callCount(), 0);
  assert.equal(slice.mock.callCount(), 0);
  for (length of [2, 4, MAX_DELIVERY_FILE_BYTES + 1]) {
    await assert.rejects(f.client.downloadFile("file"), /TELEGRAM_DELIVERY_UNAVAILABLE/);
  }
});

test("raw and URL-encoded credentials split across download chunks are rejected before 200", async (t) => {
  const f = fixture(t);
  await f.start();
  const encoded = encodeURIComponent(f.botToken);
  for (const chunks of [
    [`${"x".repeat(512)}${f.botToken}`],
    [encoded.slice(0, -1), encoded.slice(-1)],
    [f.token.slice(0, 5), f.token.slice(5, 10), f.token.slice(10)],
  ]) {
    f.reply((method) => {
      if (method === "getFile") return Response.json({ ok: true, result: { file_path: "docs/local.txt" } });
      return new Response(
        new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(Buffer.from(chunk));
            controller.close();
          },
        }),
      );
    });
    const result = await f.raw({ file_id: "file" }, DELIVERY_FILE_PATH);
    assert.equal(result.status, 502);
    assert.equal(JSON.parse(result.body).description, "invalid download");
  }
});

test("non-JSON upstream 200 holds the mutation as uncertain instead of acknowledging it", async (t) => {
  const f = fixture(t);
  await f.start();
  f.reply(() => new Response("not JSON", { status: 200 }));
  assert.equal((await f.client.transport(message)).status, 502);
  const { sends } = await f.sendJournal.snapshot();
  assert.equal(sends.length, 1);
  assert.equal(sends[0].status, "uncertain");
  assert.equal(sends[0].error, "invalid upstream JSON");
});

test("redaction, definitive 4xx vs uncertain 5xx/network/timeout and real handoff barrier", async (t) => {
  const f = fixture(t);
  const stamp = new Date().toISOString();
  writeFileSync(join(f.data, "telegram-offset.json"), JSON.stringify({ offset: 2 }), { mode: 0o600 });
  writeFileSync(
    join(f.data, "telegram-poll-inbox.json"),
    JSON.stringify({
      schema: "iva-telegram-poll-inbox/v1",
      entries: {
        "1:1": {
          bot_id: "1",
          update_id: 1,
          status: "dispatched",
          received_at: stamp,
          update: { update_id: 1 },
        },
      },
    }),
    { mode: 0o600 },
  );
  await f.start({ timeoutMs: 40 });
  f.reply(() =>
    Response.json(
      { ok: false, description: f.botToken, [f.token]: [f.token] },
      { status: 400, headers: { "x-secret": f.botToken } },
    ),
  );
  const result = await f.raw(message);
  assert.equal(result.status, 400);
  assert.match(result.body, /REDACTED/);
  for (const secret of [f.token, f.botToken]) assert.ok(!JSON.stringify(result).includes(secret));
  assert.deepEqual((await f.sendJournal.snapshot()).sends, []);
  await barrier(f.root, "1");
  f.reply(() => Response.json({ ok: false }, { status: 500 }));
  assert.equal((await f.raw(message)).status, 500);
  f.reply(() => {
    throw new Error(f.botToken);
  });
  const network = await f.raw(message);
  assert.equal(network.status, 502);
  assert.ok(!network.body.includes(f.botToken));
  f.reply(async (_, signal) => {
    await delay(1000, null, { signal });
    return Response.json({});
  });
  assert.equal((await f.raw(message)).status, 504);
  assert.deepEqual(
    (await f.sendJournal.snapshot()).sends.map((s) => s.status),
    Array(3).fill("uncertain"),
  );
  assert.ok(!readFileSync(f.sendJournal.file, "utf8").includes(f.botToken));
  await assert.rejects(barrier(f.root, "1"), /hold uncertain sends/);
});

for (const exit of [0, 75, 76]) {
  test(`poll main opens only after readiness, enforces live ownership and drains on exit ${exit}`, async (t) => {
    const f = fixture(t);
    const path = (name: string) => join(f.root, name);
    const ready = path("ready"),
      release = path("release"),
      calls = path("calls"),
      grant = path("grant");
    mkdirSync(path("guard"), { mode: 0o700 });
    writeFileSync(calls, "");
    writeFileSync(join(f.data, "telegram-offset.json"), JSON.stringify({ offset: 2 }), { mode: 0o600 });
    writeFileSync(
      grant,
      JSON.stringify({
        version: 1,
        bot_id: "777001",
        host_id: "test",
        generation: 1,
        issued_at: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      path("scenario"),
      JSON.stringify({
        core: { waitForFile: ready },
        getUpdates: [
          exit === 75
            ? { waitForFile: release, ok: false, error_code: 409, description: "conflict" }
            : { waitForFile: release, ok: true, result: [] },
        ],
      }),
    );
    const child = spawn(
      process.execPath,
      [join(import.meta.dirname, "../../../test/poll-handoff/fixtures/poll-child.ts")],
      {
        env: {
          PATH: process.env.PATH,
          HOME: f.root,
          IVA_ENV_FILE: path("empty.env"),
          ASSISTANT_DATA_DIR: f.data,
          ASSISTANT_VAULT_DIR: path("hilbert-prod/vault"),
          ASSISTANT_HOST: "http://127.0.0.1:8723",
          ASSISTANT_BEARER: "isolated",
          HILBERT_HUB_MODE: "1",
          HILBERT_PRIMARY_BOT_ID: "777001",
          HILBERT_POLL_FENCE: "1",
          HILBERT_HOST_ID: "test",
          HILBERT_POLL_GRANT_FILE: grant,
          TELEGRAM_MIGRATION_NO_DROP: "1",
          TELEGRAM_BOT_TOKEN: f.botToken,
          TELEGRAM_WEBHOOK_SECRET_TOKEN: "fixture",
          OWNER_USER_ID: "1",
          TELEGRAM_ALLOWED_USER_IDS: "1",
          HILBERT_TELEGRAM_DELIVERY_SOCKET: f.socketPath,
          HILBERT_TELEGRAM_DELIVERY_TOKEN_FILE: f.tokenFile,
          POLL_TEST_SCENARIO_FILE: path("scenario"),
          POLL_TEST_LOCK_DIR: path("guard"),
          POLL_TEST_CALL_LOG: calls,
        },
        timeout: 20_000,
      },
    );
    const done = once(child, "exit");
    async function waitCall(value: string) {
      const until = Date.now() + 10_000;
      while (!readFileSync(calls, "utf8").includes(value)) {
        assert.ok(child.exitCode === null && Date.now() < until, `missing ${value}`);
        await delay(20);
      }
    }
    try {
      await waitCall("/eve/v1/health");
      assert.equal(existsSync(f.socketPath), false);
      writeFileSync(ready, "ready");
      await waitCall("getUpdates");
      assert.equal((await f.client.transport(message)).status, 200);
      if (exit === 76) {
        unlinkSync(grant);
        assert.equal((await f.client.transport(message)).status, 503);
      }
      if (exit === 0) child.kill("SIGUSR1");
      else writeFileSync(release, "release");
      assert.equal((await done)[0], exit);
      assert.equal(existsSync(f.socketPath), false);
      assert.deepEqual((await f.sendJournal.snapshot()).sends, []);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await done;
    }
  });
}

test("close uses the remaining drain budget instead of waiting for the full request timeout", async (t) => {
  const f = fixture(t);
  const server = await f.start();
  const started = latch();
  f.reply(async (_, signal) => {
    started.resolve();
    await delay(2_000, null, { signal });
    return Response.json({ ok: true });
  });
  const interrupted = assert.rejects(f.client.transport(message), /TELEGRAM_DELIVERY_UNAVAILABLE/);
  await started.promise;
  await server.close(10);
  await interrupted;
  assert.equal((await f.sendJournal.snapshot()).sends[0]?.status, "uncertain");
});

test("close waits for the in-flight journal commit without admitting new requests", async (t) => {
  const f = fixture(t);
  const server = await f.start();
  const started = latch();
  const release = latch();
  f.reply(async () => {
    started.resolve();
    await release.promise;
    return Response.json({ ok: true });
  });
  const sent = f.client.transport(message);
  await started.promise;
  const closed = server.close();
  assert.equal(existsSync(f.socketPath), false);
  release.resolve();
  await closed;
  assert.equal((await sent).status, 200);
  assert.deepEqual((await f.sendJournal.snapshot()).sends, []);
});
