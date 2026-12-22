import { lstatSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { dirname, isAbsolute } from "node:path";
import type { TelegramApiRequestTransport } from "eve/channels/telegram";
import {
  DELIVERY_FILE_PATH,
  DELIVERY_RPC_PATH,
  MAX_DELIVERY_FILE_BYTES,
  MAX_DELIVERY_REQUEST_BYTES,
  deliveryTimeoutMs,
  readDeliveryTokenFile,
  validateSocketDirectory,
  validateSocketPath,
} from "./protocol.ts";

type Client = {
  transport: TelegramApiRequestTransport;
  downloadFile(
    fileId: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: ArrayBuffer } | { tooBig: true } | null>;
};
const unavailable = async (): Promise<never> => {
  throw new Error("TELEGRAM_DELIVERY_UNAVAILABLE");
};

// Share one file slot across Core clients. Queued callers retain no response bytes.
let downloading = false;
const waiting = new Set<() => void>();
async function acquireDownload(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("Delivery aborted", "AbortError");
  if (!downloading) {
    downloading = true;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      waiting.delete(ready);
      reject(new DOMException("Delivery aborted", "AbortError"));
    };
    const ready = () => {
      waiting.delete(ready);
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    waiting.add(ready);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function releaseDownload() {
  const next = waiting.values().next().value;
  if (next) next();
  else downloading = false;
}

async function readResponse(res: IncomingMessage): Promise<ArrayBuffer> {
  const header = res.headers["content-length"];
  const length = header === undefined ? undefined : Number(header);
  if (
    length !== undefined &&
    (!Number.isSafeInteger(length) || length < 0 || length > MAX_DELIVERY_FILE_BYTES)
  ) {
    res.destroy();
    throw new Error("invalid delivery length");
  }
  const target = length === undefined ? undefined : new Uint8Array(length);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    if (size + chunk.length > (length ?? MAX_DELIVERY_FILE_BYTES))
      throw new Error("oversize delivery response");
    if (target) target.set(chunk, size);
    else chunks.push(chunk);
    size += chunk.length;
  }
  if (target) {
    if (size !== length) throw new Error("truncated delivery response");
    return target.buffer;
  }
  const bytes = new Uint8Array(size);
  const empty = Buffer.alloc(0);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    bytes.set(chunks[i], offset);
    offset += chunks[i].length;
    chunks[i] = empty;
  }
  return bytes.buffer;
}

export function createPollDeliveryClient(options: {
  socketPath: string;
  tokenFile: string;
  token?: string;
  timeoutMs?: number;
}): Client {
  const { socketPath, tokenFile } = options;
  validateSocketPath(socketPath);
  let cache: { key: string; value: string } | undefined;
  async function bearer() {
    if (options.token) return options.token;
    const stat = lstatSync(tokenFile);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600)
      return unavailable();
    const key = `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
    if (cache?.key !== key) cache = { key, value: await readDeliveryTokenFile(tokenFile) };
    return cache.value;
  }

  async function post(path: string, input: unknown, method: string, caller?: AbortSignal) {
    const deadline = AbortSignal.timeout(Math.min(options.timeoutMs ?? Infinity, deliveryTimeoutMs(method)));
    const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
    try {
      const payload = Buffer.from(JSON.stringify(input));
      if (payload.length > MAX_DELIVERY_REQUEST_BYTES)
        return { status: 413, data: new ArrayBuffer(0), binary: false };
      const token = await bearer();
      signal.throwIfAborted();
      validateSocketDirectory(dirname(socketPath));
      const socket = lstatSync(socketPath);
      if (!socket.isSocket() || socket.uid !== process.getuid?.() || (socket.mode & 0o777) !== 0o600)
        return unavailable();
      return await new Promise<{ status: number; data: ArrayBuffer; binary: boolean }>((resolve, reject) => {
        const req = request(
          {
            socketPath,
            path,
            method: "POST",
            signal,
            agent: false,
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              "content-length": payload.length,
            },
          },
          (res) => {
            readResponse(res).then(
              (data) =>
                resolve({
                  status: res.statusCode ?? 502,
                  data,
                  binary: res.headers["content-type"] === "application/octet-stream",
                }),
              reject,
            );
          },
        );
        req.on("error", reject);
        req.end(payload);
      });
    } catch {
      if (signal.aborted)
        throw new DOMException("Delivery aborted", deadline.aborted ? "TimeoutError" : "AbortError");
      return unavailable();
    }
  }

  return {
    async transport({ method, body, signal }) {
      const { status, data } = await post(DELIVERY_RPC_PATH, { method, body }, method, signal);
      try {
        return {
          status,
          ok: status >= 200 && status < 300,
          body: data.byteLength ? JSON.parse(Buffer.from(data).toString()) : null,
        };
      } catch {
        return unavailable();
      }
    },
    async downloadFile(fileId, signal) {
      await acquireDownload(signal);
      try {
        const { status, data, binary } = await post(DELIVERY_FILE_PATH, { file_id: fileId }, "getFile", signal);
        if (status === 413) return { tooBig: true };
        if (status !== 200 || !binary) return null;
        return { bytes: data };
      } finally {
        releaseDownload();
      }
    },
  };
}

export function createHubDeliveryTransport(env: NodeJS.ProcessEnv = process.env): Client | null {
  const socketPath = env.HILBERT_TELEGRAM_DELIVERY_SOCKET;
  const tokenFile = env.HILBERT_TELEGRAM_DELIVERY_TOKEN_FILE;
  if (env.HILBERT_HUB_MODE !== "1" && !socketPath) return null;
  if (socketPath && tokenFile && isAbsolute(tokenFile) && !tokenFile.split("/").includes("..")) {
    try {
      return createPollDeliveryClient({ socketPath, tokenFile });
    } catch {
      // Invalid configuration is still a tokenless channel, never direct HTTP.
    }
  }
  return { transport: unavailable, downloadFile: unavailable };
}
