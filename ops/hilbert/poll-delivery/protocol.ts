import { createHash, timingSafeEqual } from "node:crypto";
import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  allowedGuestUserIds,
  allowedGroupChatIds,
  readAccessRegistry,
  resolveOwnerUserId,
} from "../../../agent/lib/hilbert-scope.ts";
import { readRegularFile } from "../poll-fence/files.ts";

export const DELIVERY_RPC_PATH = "/v1/telegram/call";
export const DELIVERY_FILE_PATH = "/v1/telegram/file";
export const MAX_DELIVERY_REQUEST_BYTES = 256 * 1024;
export const MAX_DELIVERY_FILE_BYTES = 20 * 1024 * 1024;
export const ALLOWED_DELIVERY_METHODS: ReadonlySet<string> = new Set([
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
]);
export const CHAT_SCOPED_METHODS: ReadonlySet<string> = new Set(
  [...ALLOWED_DELIVERY_METHODS].filter((name) => name !== "answerCallbackQuery" && name !== "getFile"),
);

export function deliveryTimeoutMs(method: string): number {
  if (method === "setMessageReaction") return 5_000;
  if (method === "sendRichMessageDraft" || method === "sendChatAction") return 10_000;
  return 30_000;
}

export function deliveryChatAllowed(value: unknown, env: NodeJS.ProcessEnv): boolean {
  if (typeof value !== "string" && !Number.isSafeInteger(value)) return false;
  const id = String(value);
  if (!/^-?[1-9]\d{0,23}$/u.test(id)) return false;
  try {
    // A broken revocation registry closes even the owner path. Read once per decision.
    const registry = readAccessRegistry(env);
    return id.startsWith("-")
      ? allowedGroupChatIds(env, registry).has(id)
      : id === resolveOwnerUserId(env) || allowedGuestUserIds(env, registry).has(id);
  } catch {
    return false;
  }
}

export function validCallbackId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && value.trim().length > 0;
}
export function validFileId(value: unknown): value is string {
  return validCallbackId(value) && !/[\s\p{Cc}]/u.test(value);
}
export function validFilePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !value.includes("..") &&
    /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/u.test(value) &&
    !value.split("/").includes(".")
  );
}

export async function readDeliveryTokenFile(path: string): Promise<string> {
  // Don't block opening a FIFO. readRegularFile also checks the opened fd.
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error("invalid delivery credential");
  const token = (await readRegularFile(path, { mode: 0o600, label: "delivery credential" })).trim();
  if (!token || /[\s\p{Cc}]/u.test(token)) throw new Error("invalid delivery credential");
  return token;
}

export function verifyDeliveryBearer(header: string | undefined, expected: string): boolean {
  const digest = (str: string) => createHash("sha256").update(str).digest();
  return !!expected && timingSafeEqual(digest(header ?? ""), digest(`Bearer ${expected}`));
}

export function validateSocketDirectory(dir: string): void {
  const parent = lstatSync(dir);
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o077) !== 0)
    throw new Error("unsafe delivery socket directory");
}

export function validateSocketPath(socketPath: string): void {
  if (
    !isAbsolute(socketPath) ||
    socketPath.includes("..") ||
    socketPath.endsWith("/") ||
    /\p{Cc}/u.test(socketPath) ||
    Buffer.byteLength(socketPath) > 100
  ) {
    throw new Error("invalid delivery socket path");
  }
}

export function redactDeliveryText(text: string, secrets: readonly string[]): string {
  for (const secret of secrets) {
    if (!secret) continue;
    text = text.replaceAll(secret, "[REDACTED]").replaceAll(encodeURIComponent(secret), "[REDACTED]");
  }
  return text;
}

export function redactDeliveryJson(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redactDeliveryText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactDeliveryJson(item, secrets));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      redactDeliveryText(key, secrets),
      redactDeliveryJson(item, secrets),
    ]),
  );
}
