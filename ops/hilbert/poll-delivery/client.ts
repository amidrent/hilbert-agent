import { lstatSync } from "node:fs";
import { request } from "node:http";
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
        return { status: 413, data: Buffer.alloc(0), binary: false };
      const token = await bearer();
      signal.throwIfAborted();
      validateSocketDirectory(dirname(socketPath));
      const socket = lstatSync(socketPath);
      if (!socket.isSocket() || socket.uid !== process.getuid?.() || (socket.mode & 0o777) !== 0o600)
        return unavailable();
      return await new Promise<{ status: number; data: Buffer; binary: boolean }>((resolve, reject) => {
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
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > MAX_DELIVERY_FILE_BYTES) res.destroy(new Error("oversize delivery response"));
              else chunks.push(chunk);
            });
            res.on("error", reject);
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 502,
                data: Buffer.concat(chunks, size),
                binary: res.headers["content-type"] === "application/octet-stream",
              }),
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
          body: data.length ? JSON.parse(data.toString()) : null,
        };
      } catch {
        return unavailable();
      }
    },
    async downloadFile(fileId, signal) {
      const { status, data, binary } = await post(DELIVERY_FILE_PATH, { file_id: fileId }, "getFile", signal);
      if (status === 413) return { tooBig: true };
      if (status !== 200 || !binary) return null;
      return { bytes: data.buffer.slice(data.byteOffset, data.byteOffset + data.length) as ArrayBuffer };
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
