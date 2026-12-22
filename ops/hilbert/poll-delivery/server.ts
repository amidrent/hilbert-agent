import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { redactTelegramBody } from "../../../scripts/lib/notice.ts";
import { readGrantFileStatus } from "../poll-fence/grant.ts";
import { assertNoBlockingLatch } from "../poll-fence/latch.ts";
import type { TelegramSendJournalLike } from "../poll-fence/pending-sends.ts";
import {
  ALLOWED_DELIVERY_METHODS,
  CHAT_SCOPED_METHODS,
  DELIVERY_FILE_PATH,
  DELIVERY_RPC_PATH,
  MAX_DELIVERY_FILE_BYTES,
  MAX_DELIVERY_REQUEST_BYTES,
  deliveryChatAllowed,
  deliveryTimeoutMs,
  readDeliveryTokenFile,
  redactDeliveryJson,
  validCallbackId,
  validFileId,
  validFilePath,
  validateSocketDirectory,
  validateSocketPath,
  verifyDeliveryBearer,
} from "./protocol.ts";

type Options = {
  socketPath: string;
  tokenFile: string;
  botToken: string;
  apiBaseUrl?: string;
  env?: NodeJS.ProcessEnv;
  sendJournal: TelegramSendJournalLike;
  isDeliveryAllowed: () => boolean | Promise<boolean>;
  timeoutMs?: number;
  drainMs?: number;
};

// Never adopt a different generation on behalf of an already-running poller.
export async function liveDeliveryGrant(owner: {
  grantFile: string;
  latchFile: string;
  botId: string;
  hostId: string;
  generation: number;
}): Promise<boolean> {
  const status = await readGrantFileStatus(owner.grantFile);
  if (
    status.status !== "valid" ||
    status.grant.bot_id !== owner.botId ||
    status.grant.host_id !== owner.hostId ||
    status.grant.generation !== owner.generation
  )
    return false;
  try {
    await assertNoBlockingLatch({ file: owner.latchFile, generation: owner.generation });
    return true;
  } catch {
    return false;
  }
}

const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

function json(res: ServerResponse, status: number, value: unknown) {
  const bytes = JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json", connection: "close" });
  res.end(bytes);
}
function fail(res: ServerResponse, status: number, description: string) {
  json(res, status, { ok: false, error_code: status, description });
}
function tooBig(res: ServerResponse) {
  json(res, 413, { ok: false, too_big: true, description: "file is too big" });
}

async function requestBody(req: IncomingMessage): Promise<unknown> {
  if (Number(req.headers["content-length"]) > MAX_DELIVERY_REQUEST_BYTES) throw new RangeError();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_DELIVERY_REQUEST_BYTES) throw new RangeError();
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

async function download(res: ServerResponse, url: string, signal: AbortSignal, secrets: string[]) {
  const response = await fetch(url, { signal, redirect: "error" });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return fail(res, 502, "download failed");
  }
  if (Number(response.headers.get("content-length")) > MAX_DELIVERY_FILE_BYTES) {
    await response.body.cancel();
    return tooBig(res);
  }
  // Stage bounded chunks before committing 200: even a chunked or compressed
  // response with no trustworthy Content-Length must be able to return 413.
  const chunks: Uint8Array[] = [];
  let size = 0;
  const targets = [...new Set(secrets.filter(Boolean).flatMap((s) => [s, encodeURIComponent(s)]))];
  const overlap = Math.max(1, ...targets.map((s) => Buffer.byteLength(s))) - 1;
  let tail: Uint8Array = Buffer.alloc(0);
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_DELIVERY_FILE_BYTES) return tooBig(res);
    // Scan the chunk in place; only copy the small window spanning the boundary.
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const boundary = Buffer.concat([tail, chunk.subarray(0, overlap)]);
    if (targets.some((target) => bytes.includes(target) || boundary.includes(target)))
      return fail(res, 502, "invalid download");
    const end = chunk.length >= overlap ? chunk : boundary;
    tail = end.subarray(Math.max(0, end.length - overlap));
    chunks.push(chunk);
  }
  res.writeHead(200, {
    "content-type": "application/octet-stream",
    "content-length": size,
    connection: "close",
  });
  await pipeline(chunks, res, { signal });
}

export async function startPollDeliveryServer(options: Options) {
  const { socketPath, botToken, sendJournal } = options;
  validateSocketPath(socketPath);
  if (!botToken) throw new Error("missing poll credential");
  const token = await readDeliveryTokenFile(options.tokenFile);
  const secrets = [botToken, token];
  const base = (options.apiBaseUrl ?? "https://api.telegram.org").replace(/\/+$/, "");
  const env = options.env ?? process.env;
  const shutdown = new AbortController();
  let closing = false;
  let downloading = false;
  async function allowed() {
    try {
      return !closing && (await options.isDeliveryAllowed()) && !closing;
    } catch {
      return false;
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "POST") return fail(res, 405, "POST required");
    const file = req.url === DELIVERY_FILE_PATH;
    if (!file && req.url !== DELIVERY_RPC_PATH) return fail(res, 404, "not found");
    if (
      !verifyDeliveryBearer(req.headers.authorization, token) ||
      req.headersDistinct.authorization?.length !== 1
    )
      return fail(res, 401, "unauthorized");
    if (!file) return dispatch(req, res, false);
    // Reserve before the first await, including getFile and the response pipeline.
    if (downloading) return fail(res, 503, "download busy");
    downloading = true;
    try {
      await dispatch(req, res, true);
    } finally {
      downloading = false;
    }
  }

  async function dispatch(req: IncomingMessage, res: ServerResponse, file: boolean) {
    if (!(await allowed())) return fail(res, 503, "delivery fenced");
    let input: unknown;
    try {
      input = await requestBody(req);
    } catch (error) {
      return fail(res, error instanceof RangeError ? 413 : 400, "invalid request");
    }
    if (!record(input)) return fail(res, 400, "invalid request");
    if (file) {
      if (Object.keys(input).length !== 1 || !validFileId(input.file_id))
        return fail(res, 400, "invalid file_id");
    } else if (
      typeof input.method !== "string" ||
      (input.body !== undefined && !record(input.body)) ||
      Object.keys(input).some((key) => key !== "method" && key !== "body")
    ) {
      return fail(res, 400, "invalid call");
    }
    const method = file ? "getFile" : (input.method as string);
    const body = file ? input : ((input.body ?? {}) as Record<string, unknown>);
    if (!ALLOWED_DELIVERY_METHODS.has(method)) return fail(res, 403, "METHOD_FORBIDDEN");
    if (method === "getFile" && !validFileId(body.file_id)) return fail(res, 400, "invalid file_id");
    if (method === "answerCallbackQuery" && !validCallbackId(body.callback_query_id))
      return fail(res, 400, "invalid callback_query_id");
    const scoped = CHAT_SCOPED_METHODS.has(method);
    const reply = body.reply_parameters;
    const targetsAllowed = () =>
      !("inline_message_id" in body || "business_connection_id" in body) &&
      deliveryChatAllowed(body.chat_id, env) &&
      (reply === undefined ||
        (record(reply) && (reply.chat_id === undefined || deliveryChatAllowed(reply.chat_id, env))));
    if (scoped && !targetsAllowed()) return fail(res, 403, "CHAT_FORBIDDEN");
    const payload = JSON.stringify(redactDeliveryJson(await redactTelegramBody(body), secrets));
    if (closing || res.destroyed) return fail(res, 503, "delivery fenced");
    const mutating = method !== "getFile" && method !== "sendChatAction";
    const id = mutating ? await sendJournal.begin(method) : undefined;
    // Recheck after the body, outbound gate and journal I/O, not just at accept.
    if (!(await allowed()) || res.destroyed) {
      if (id) await sendJournal.complete(id);
      return fail(res, 503, "delivery fenced");
    }
    if (scoped && !targetsAllowed()) {
      if (id) await sendJournal.complete(id);
      return fail(res, 403, "CHAT_FORBIDDEN");
    }
    const deadline = AbortSignal.timeout(Math.min(options.timeoutMs ?? Infinity, deliveryTimeoutMs(method)));
    const disconnected = new AbortController();
    res.once("close", () => disconnected.abort());
    const signal = AbortSignal.any([deadline, disconnected.signal, shutdown.signal]);
    try {
      const upstream = await fetch(`${base}/bot${botToken}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
        signal,
        redirect: "error",
      });
      const raw = await upstream.text();
      let result: unknown;
      try {
        result = JSON.parse(raw);
      } catch {
        if (upstream.ok) {
          if (id) await sendJournal.uncertain(id, "invalid upstream JSON");
          return fail(res, 502, "invalid Telegram response");
        }
        result = { ok: false, description: raw || "invalid Telegram response" };
      }
      if (id) {
        if (upstream.status >= 500) await sendJournal.uncertain(id, "upstream server failure");
        else await sendJournal.complete(id);
      }
      if (file && record(result) && /too big/i.test(String(result.description))) return tooBig(res);
      if (file && !upstream.ok) return fail(res, upstream.status, "getFile failed");
      if (method === "getFile" && upstream.ok) {
        const info = record(result) && record(result.result) ? result.result : null;
        if (!info || !validFilePath(info.file_path)) return fail(res, 502, "invalid file path");
        if (file) {
          if (Number(info.file_size) > MAX_DELIVERY_FILE_BYTES) return tooBig(res);
          if (!(await allowed())) return fail(res, 503, "delivery fenced");
          return await download(res, `${base}/file/bot${botToken}/${info.file_path}`, signal, secrets);
        }
      }
      json(res, upstream.status, redactDeliveryJson(result, secrets));
    } catch {
      if (id) await sendJournal.uncertain(id, "upstream request interrupted");
      if (!res.headersSent) fail(res, deadline.aborted ? 504 : 502, "Telegram request failed");
    }
  }

  const dir = dirname(socketPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  validateSocketDirectory(dir);
  const pending = new Set<Promise<void>>();
  const server = createServer({ requestTimeout: 30_000 }, (req, res) => {
    const task = handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else fail(res, 502, "delivery failed");
    });
    pending.add(task);
    void task.finally(() => pending.delete(task));
  });
  // libuv automatically unlinks its bind name on close. Publish by rename so
  // this cannot delete a successor's socket (or an unrelated replacement).
  const bindPath = join(dir, randomBytes(6).toString("base64url"));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(bindPath, resolve);
  });
  const ours = lstatSync(bindPath);
  try {
    chmodSync(bindPath, 0o600);
    const old = lstatSync(socketPath, { throwIfNoEntry: false });
    if (old) {
      if (!old.isSocket()) throw new Error("unsafe delivery socket target");
      unlinkSync(socketPath);
    }
    renameSync(bindPath, socketPath);
  } catch (error) {
    server.close();
    throw error;
  }

  async function drain(drainMs = options.drainMs ?? 32_000) {
    closing = true;
    const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
    const current = lstatSync(socketPath, { throwIfNoEntry: false });
    if (current?.isSocket() && current.dev === ours.dev && current.ino === ours.ino) unlinkSync(socketPath);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all([stopped, ...pending]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, drainMs);
      }),
    ]);
    clearTimeout(timer);
    shutdown.abort();
    server.closeAllConnections();
  }
  let closed: Promise<void> | undefined;
  return { close: (drainMs?: number) => (closed ??= drain(drainMs)) };
}
