// Loopback client for Core's authenticated Telegram model-config route.
//
// In hub mode (`HILBERT_HUB_MODE=1`) the Poller must never read model/provider/key
// variables from `poll.env`; every read/check/save travels over 127.0.0.1 with the
// webhook secret and a transient `fetch failed` retry (2 retries, 250ms/600ms).
import { TELEGRAM_MODEL_CONFIG_ROUTE } from "#lib/telegram-model-config-route.ts";
import { SECRET } from "./config.ts";
import { isTransientNetworkError } from "../lib/transient-fetch.ts";

function defaultBaseUrl(): string {
  const configured = process.env.ASSISTANT_HOST?.trim();
  if (configured) return configured.replace(/\/$/u, "");
  const port = process.env.IVA_PORT ?? process.env.PORT ?? "8723";
  return `http://127.0.0.1:${port}`;
}

function defaultSecret(): string {
  return process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN ?? SECRET ?? "";
}

export interface ModelConfigRequest {
  action: "get" | "list-models" | "check-key" | "save";
  [key: string]: unknown;
}

export interface ModelConfigClientOptions {
  baseUrl?: string;
  secret?: string;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  retries?: number;
  delays?: readonly number[];
}

export interface ModelConfigErrorPayload {
  ok: false;
  code: string;
  message: string;
  status?: number;
}

export class ModelConfigClientError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  readonly payload: ModelConfigErrorPayload | undefined;

  constructor(
    code: string,
    message: string,
    status?: number,
    payload?: ModelConfigErrorPayload,
  ) {
    super(message);
    this.name = "ModelConfigClientError";
    this.code = code;
    this.status = status;
    this.payload = payload;
  }
}

const RETRY_DELAYS_MS = [250, 600] as const;
const TIMEOUT_MS = 10_000;
const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function isHubMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HILBERT_HUB_MODE === "1";
}

export function modelConfigUrl(baseUrl: string = defaultBaseUrl()): string {
  return `${baseUrl.replace(/\/$/u, "")}${TELEGRAM_MODEL_CONFIG_ROUTE}`;
}

export async function requestModelConfig<T = Record<string, unknown>>(
  body: ModelConfigRequest,
  options: ModelConfigClientOptions = {},
): Promise<T> {
  const fetchFn = options.fetchFn ?? fetch;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const delays = options.delays ?? RETRY_DELAYS_MS;
  const maxRetries = options.retries ?? delays.length;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const url = modelConfigUrl(options.baseUrl ?? defaultBaseUrl());
  const secret = options.secret ?? defaultSecret();
  let attempt = 0;
  let response: Response;
  for (;;) {
    try {
      response = await fetchFn(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": secret,
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      break;
    } catch (error) {
      if (!isTransientNetworkError(error) || attempt >= maxRetries)
        throw error;
      const delay = delays[Math.min(attempt, delays.length - 1)] ?? 0;
      attempt += 1;
      await sleepFn(delay);
    }
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ModelConfigClientError(
      "invalid_response",
      "model-config route returned invalid JSON",
      response.status,
    );
  }
  if (payload === null || typeof payload !== "object")
    throw new ModelConfigClientError(
      "invalid_response",
      "model-config route returned a malformed response",
      response.status,
    );
  const record = payload as Record<string, unknown>;
  if (!response.ok || record.ok !== true) {
    const code =
      typeof record.code === "string"
        ? record.code
        : response.ok
          ? "request_failed"
          : `http_${response.status}`;
    const message =
      typeof record.message === "string"
        ? record.message
        : `model-config request failed (${response.status})`;
    const errorPayload: ModelConfigErrorPayload = {
      ok: false,
      code,
      message,
      ...(typeof record.status === "number"
        ? { status: record.status }
        : { status: response.status }),
    };
    throw new ModelConfigClientError(
      code,
      message,
      errorPayload.status,
      errorPayload,
    );
  }
  return payload as T;
}

export async function getCoreModelConfig(
  options: ModelConfigClientOptions = {},
): Promise<Record<string, unknown>> {
  const result = await requestModelConfig<{ ok: true; config: Record<string, unknown> }>(
    { action: "get" },
    options,
  );
  return result.config;
}

export async function listCoreModels(
  provider: string,
  options: ModelConfigClientOptions & { key?: string; base?: string } = {},
): Promise<Array<{ id: string; label?: string; reasoningLevels: string[] }>> {
  const result = await requestModelConfig<{
    ok: true;
    models: Array<{ id: string; label?: string; reasoningLevels: string[] }>;
  }>(
    {
      action: "list-models",
      provider,
      ...(options.key === undefined ? {} : { key: options.key }),
      ...(options.base === undefined ? {} : { base: options.base }),
    },
    options,
  );
  return Array.isArray(result.models) ? result.models : [];
}

export async function checkCoreProviderKey(
  provider: string,
  key: string,
  options: ModelConfigClientOptions & { base?: string } = {},
): Promise<void> {
  await requestModelConfig(
    {
      action: "check-key",
      provider,
      key,
      ...(options.base === undefined ? {} : { base: options.base }),
    },
    options,
  );
}

export async function saveCoreModelConfig(
  draft: Record<string, unknown>,
  options: ModelConfigClientOptions = {},
): Promise<Record<string, unknown>> {
  const result = await requestModelConfig<{
    ok: true;
    config: Record<string, unknown>;
  }>(
    { action: "save", ...draft },
    options,
  );
  return result.config;
}

export function createModelConfigClient(options: ModelConfigClientOptions = {}) {
  return {
    get: () => getCoreModelConfig(options),
    listModels: (
      provider: string,
      input: { key?: string; base?: string } = {},
    ) => listCoreModels(provider, { ...options, ...input }),
    checkKey: (provider: string, key: string, base?: string) =>
      checkCoreProviderKey(provider, key, {
        ...options,
        ...(base === undefined ? {} : { base }),
      }),
    save: (draft: Record<string, unknown>) =>
      saveCoreModelConfig(draft, options),
  };
}
