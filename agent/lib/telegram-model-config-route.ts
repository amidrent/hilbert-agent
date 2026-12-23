// Authenticated Core loopback model-configuration API for hub-mode Poller.
//
// In split-env deployments the Poller only owns Telegram tokens/allowlist in
// `poll.env`; `hilbert.env` (Core's IVA_ENV_FILE) is the single source of truth
// for MODEL_PROVIDER, *_MODEL, *_API_KEY, CUSTOM_BASE_URL, HELPER_MODEL and
// THINKING_EFFORT. This route lets the Poller read/verify/save that config without
// ever touching `poll.env` or receiving raw secrets back.
//
// Secret-free response invariant: responses carry only `hasKey: boolean`, never an
// API key, bearer token, or raw `.env` dump; error messages never echo submitted keys.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { verifyTelegramRequest } from "eve/channels/telegram";
import {
  buildModelConfigView,
  catalogModelFor,
  checkHttpProviderKey,
  fetchHttpModelOptions,
  HUB_ALLOWED_PROVIDERS,
  isBannedModel,
  isHubAllowedProvider,
  isValidEnvLiteralValue,
  isValidHttpsBaseUrl,
  isValidHubModelId,
  ModelConfigError,
  MODEL_PROVIDER_META,
  parseEnvText,
  readEnvValues,
  upsertEnv,
  validateHttpModelSelection,
  type EnvValues,
  type ModelConfigView,
  type ModelProviderId,
} from "../../packages/model-config/index.ts";

export const TELEGRAM_MODEL_CONFIG_ROUTE =
  "/eve/v1/telegram/model-config";

const CANONICAL_EFFORTS = new Set([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

function coreEnvPath(): string {
  const configured = process.env.IVA_ENV_FILE?.trim();
  return resolve(process.cwd(), configured || ".env");
}

function isHubMode(): boolean {
  return process.env.HILBERT_HUB_MODE === "1";
}

function parseProcessEnv(): EnvValues {
  const env: EnvValues = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  return env;
}

async function readCoreEnv(path: string): Promise<EnvValues> {
  if (existsSync(path)) return readEnvValues(path);
  // Fallback only when the env file does not exist (unit tests / local runs).
  return parseProcessEnv();
}

function errorResponse(
  status: number,
  code: string,
  message: string,
): Response {
  return Response.json(
    { ok: false, code, message, status },
    { status },
  );
}

function badRequest(code: string, message: string): never {
  throw new ModelConfigError(code, message, { status: 400 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireHubProvider(raw: string | undefined) {
  if (!isHubAllowedProvider(raw))
    badRequest(
      "disallowed_provider",
      `provider must be one of: ${HUB_ALLOWED_PROVIDERS.join(", ")}`,
    );
  return raw;
}

function assertProvider(
  raw: unknown,
  hubMode: boolean,
): ModelProviderId {
  if (typeof raw !== "string" || !raw)
    badRequest("invalid_request", "provider is required");
  if (hubMode) return requireHubProvider(raw);
  if (!Object.hasOwn(MODEL_PROVIDER_META, raw))
    badRequest("unsupported_provider", "unknown provider");
  if (!["opencode", "openrouter", "custom"].includes(raw))
    badRequest("unsupported_provider", "provider is not an HTTP provider");
  return raw as ModelProviderId;
}

function assertKey(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim().length === 0)
    badRequest("invalid_request", "key is required");
  return raw;
}

function optionalString(
  value: unknown,
  field: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string")
    badRequest("invalid_request", `${field} must be a string`);
  return value;
}

function normalizeBase(provider: ModelProviderId, base: string | undefined) {
  if (provider !== "custom") return undefined;
  if (!base || !base.trim()) return undefined;
  return base.trim().replace(/\/+$/u, "");
}

function normalizeEffort(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string")
    badRequest("invalid_request", "effort must be a string or null");
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  if (!CANONICAL_EFFORTS.has(trimmed))
    badRequest("invalid_effort", "invalid THINKING_EFFORT");
  return trimmed;
}

function normalizeModel(provider: ModelProviderId, model: string): string {
  const trimmed = model.trim();
  if (isBannedModel(trimmed))
    badRequest("banned_model", "model is banned (D-150)");
  return provider === "opencode"
    ? trimmed.replace(/^opencode-go\//u, "")
    : trimmed;
}

async function handleGet(
  envPath: string,
  hubMode: boolean,
): Promise<Response> {
  const env = await readCoreEnv(envPath);
  const config: ModelConfigView = buildModelConfigView(env, { hubMode });
  return Response.json({ ok: true, config });
}

async function handleListModels(
  body: Record<string, unknown>,
  env: EnvValues,
  hubMode: boolean,
): Promise<Response> {
  const provider = assertProvider(body.provider, hubMode);
  const requestKey = optionalString(body.key, "key");
  const requestBase = optionalString(body.base, "base");
  const meta = MODEL_PROVIDER_META[provider];
  const key =
    requestKey !== undefined
      ? requestKey
      : meta.keyVar
        ? env[meta.keyVar]
        : undefined;
  const base = normalizeBase(
    provider,
    requestBase !== undefined ? requestBase : meta.baseVar ? env[meta.baseVar] : undefined,
  );
  if (provider === "custom" && hubMode) {
    if (!base || !isValidHttpsBaseUrl(base))
      badRequest("invalid_base", "custom provider requires a valid https:// base");
  }
  if (provider === "custom" && !base)
    badRequest("base_missing", "CUSTOM_BASE_URL is not set");
  const models = (
    await fetchHttpModelOptions(provider, {
      ...(key === undefined ? {} : { key }),
      ...(base === undefined ? {} : { base }),
    })
  ).filter((option) => !isBannedModel(option.id));
  return Response.json({ ok: true, models });
}

async function handleCheckKey(
  body: Record<string, unknown>,
  env: EnvValues,
  hubMode: boolean,
): Promise<Response> {
  const provider = assertProvider(body.provider, hubMode);
  const key = assertKey(body.key);
  const requestBase = optionalString(body.base, "base");
  const meta = MODEL_PROVIDER_META[provider];
  const base = normalizeBase(
    provider,
    requestBase !== undefined ? requestBase : meta.baseVar ? env[meta.baseVar] : undefined,
  );
  if (provider === "custom" && hubMode) {
    if (!base || !isValidHttpsBaseUrl(base))
      badRequest("invalid_base", "custom provider requires a valid https:// base");
  }
  if (provider === "custom" && !base)
    badRequest("base_missing", "CUSTOM_BASE_URL is not set");
  await checkHttpProviderKey(provider, key, {
    ...(base === undefined ? {} : { base }),
  });
  return Response.json({ ok: true });
}

function staleSelection(): never {
  throw new ModelConfigError(
    "stale_selection",
    "selected provider or model no longer matches the active configuration",
    { status: 409 },
  );
}

function assertHubKey(raw: string | undefined): string {
  if (typeof raw !== "string" || raw.trim().length === 0)
    badRequest("missing_key", "provider API key is required in hub mode");
  if (!isValidEnvLiteralValue(raw))
    badRequest("invalid_key", "provider API key has invalid characters");
  return raw;
}

// Unlike catalogModelFor, a save must never infer a missing active model.
function hubActiveModel(provider: ModelProviderId, raw: string): string {
  const model = normalizeModel(provider, raw);
  if (isBannedModel(model))
    badRequest("banned_model", "active model is banned (D-150)");
  if (!isValidEnvLiteralValue(raw) || !isValidHubModelId(model))
    badRequest("invalid_model", "active model id is invalid");
  return model;
}

// check-prod-env.sh --hub-mode checks retained settings as well as the
// selected provider. Validate the resulting map so a save can repair drift.
function assertHubPostSaveParity(postEnv: EnvValues): void {
  const provider = requireHubProvider(postEnv.MODEL_PROVIDER);
  const meta = MODEL_PROVIDER_META[provider];
  assertHubKey(meta.keyVar ? postEnv[meta.keyVar] : undefined);
  if (
    (provider === "custom" || Object.hasOwn(postEnv, "CUSTOM_BASE_URL")) &&
    !isValidHttpsBaseUrl(postEnv.CUSTOM_BASE_URL)
  )
    badRequest("invalid_base", "CUSTOM_BASE_URL must be a valid https:// base");
  hubActiveModel(provider, postEnv[meta.modelVar] ?? "");

  if (Object.hasOwn(postEnv, "OPENCODE_MODEL")) {
    if (isBannedModel(postEnv.OPENCODE_MODEL))
      badRequest("banned_model", "OpenCode model is banned (D-150)");
    if (!isValidEnvLiteralValue(postEnv.OPENCODE_MODEL))
      badRequest("invalid_model", "OpenCode model id is invalid");
  }
  const helper = postEnv.HELPER_MODEL;
  if (helper && isBannedModel(helper))
    badRequest("banned_model", "helper model is banned (D-150)");
  if (helper && (!isValidEnvLiteralValue(helper) || !isValidHubModelId(helper)))
    badRequest("invalid_model", "helper model id is invalid");
  if (postEnv.THINKING_EFFORT && !CANONICAL_EFFORTS.has(postEnv.THINKING_EFFORT))
    badRequest("invalid_effort", "invalid THINKING_EFFORT");
}

async function handleSave(
  body: Record<string, unknown>,
  envPath: string,
  hubMode: boolean,
): Promise<Response> {
  const flow = body.flow;
  if (flow !== "model" && flow !== "think")
    badRequest("invalid_request", 'flow must be "model" or "think"');
  const provider = assertProvider(body.provider, hubMode);
  if (typeof body.model !== "string" || !body.model.trim())
    badRequest("invalid_request", "model is required");
  const model = normalizeModel(provider, body.model);
  if (hubMode && !isValidHubModelId(model))
    badRequest("invalid_model", "model id is invalid");
  if (hubMode && !existsSync(envPath))
    badRequest("invalid_request", "hub configuration file is missing");
  const env = hubMode ? await readEnvValues(envPath) : await readCoreEnv(envPath);

  const meta = MODEL_PROVIDER_META[provider];
  const previousProvider = (env.MODEL_PROVIDER ?? "").trim();
  const providerChanged = previousProvider !== provider;

  const dropKey =
    body.dropKey === undefined
      ? false
      : typeof body.dropKey === "boolean"
        ? body.dropKey
        : badRequest("invalid_request", "dropKey must be a boolean");
  const helperSame =
    body.helperSame === undefined
      ? false
      : typeof body.helperSame === "boolean"
        ? body.helperSame
        : badRequest("invalid_request", "helperSame must be a boolean");
  if (body.helperModel !== undefined && body.helperModel !== null && typeof body.helperModel !== "string")
    badRequest("invalid_request", "helperModel must be a string or null");
  const requestKey = optionalString(body.key, "key");
  const requestBase = optionalString(body.base, "base");

  const hasNewKey = requestKey !== undefined && requestKey.length > 0;
  const existingKey = meta.keyVar ? env[meta.keyVar] : undefined;
  const effectiveKey = dropKey
    ? undefined
    : hasNewKey
      ? requestKey
      : existingKey;
  const base = normalizeBase(
    provider,
    requestBase !== undefined
      ? requestBase
      : meta.baseVar
        ? env[meta.baseVar]
        : undefined,
  );
  const nextEffort =
    flow === "think" || Object.hasOwn(body, "effort")
      ? normalizeEffort(body.effort)
      : undefined;
  const helperProvided =
    body.helperModel !== undefined && body.helperModel !== null;
  const helperValue =
    typeof body.helperModel === "string" ? body.helperModel.trim() : "";
  const clearHelper =
    helperSame ||
    body.helperModel === null ||
    (typeof body.helperModel === "string" && helperValue === "");

  if (flow === "think") {
    const currentProvider = hubMode
      ? requireHubProvider(previousProvider)
      : (env.MODEL_PROVIDER ?? "opencode").trim();
    if (currentProvider !== provider) staleSelection();
    const currentRawModel = (env[meta.modelVar] ?? "").trim();
    const currentModel = hubMode
      ? hubActiveModel(provider, currentRawModel)
      : catalogModelFor(provider, env);
    if (!hubMode) {
      if (isBannedModel(currentRawModel) || isBannedModel(currentModel))
        badRequest("banned_model", "active model is banned (D-150)");
      if (isBannedModel(env.HELPER_MODEL))
        badRequest("banned_model", "helper model is banned (D-150)");
    }
    if (model !== currentModel) staleSelection();
  } else {
    if (hubMode) {
      assertHubKey(effectiveKey);
      if (provider === "custom") {
        if (!base || !isValidHttpsBaseUrl(base))
          badRequest(
            "invalid_base",
            "custom provider requires a valid https:// base",
          );
      }
    }
    if (provider === "custom" && !base)
      badRequest("base_missing", "CUSTOM_BASE_URL is not set");
    if (helperValue && isBannedModel(helperValue))
      badRequest("banned_model", "helper model is banned (D-150)");
    if (helperValue && hubMode && !isValidHubModelId(helperValue))
      badRequest("invalid_model", "helper model id is invalid");
  }

  const opencodeProtocol = env.OPENCODE_PROTOCOL;
  if (flow === "model") {
    await validateHttpModelSelection(
      {
        provider,
        model,
        ...(effectiveKey === undefined ? {} : { key: effectiveKey }),
        ...(base === undefined ? {} : { base }),
        ...(opencodeProtocol === undefined ? {} : { opencodeProtocol }),
      },
    );
  }

  const updates: Record<string, string | null> = {};
  if (flow === "think") {
    updates.THINKING_EFFORT = nextEffort!;
  } else {
    updates.MODEL_PROVIDER = provider;
    updates[meta.modelVar] = model;
    if (nextEffort !== undefined) updates.THINKING_EFFORT = nextEffort;
    if (clearHelper) {
      updates.HELPER_MODEL = null;
    } else if (helperProvided && helperValue) {
      await validateHttpModelSelection(
        {
          provider,
          model: helperValue,
          ...(effectiveKey === undefined ? {} : { key: effectiveKey }),
          ...(base === undefined ? {} : { base }),
          ...(opencodeProtocol === undefined ? {} : { opencodeProtocol }),
        },
      );
      updates.HELPER_MODEL = helperValue;
    } else if (providerChanged) {
      updates.HELPER_MODEL = null;
    }

    if (meta.baseVar && provider === "custom" && base)
      updates[meta.baseVar] = base;
    if (meta.keyVar) {
      if (dropKey) updates[meta.keyVar] = null;
      else if (hasNewKey) updates[meta.keyVar] = requestKey;
    }
  }

  if (hubMode) {
    const postEnv = { ...env };
    for (const [key, value] of Object.entries(updates)) {
      if (value === null) delete postEnv[key];
      else postEnv[key] = value;
    }
    assertHubPostSaveParity(postEnv);
  }
  await upsertEnv(envPath, updates);
  const freshEnv = existsSync(envPath)
    ? await readEnvValues(envPath)
    : parseEnvText("");
  const config = buildModelConfigView(freshEnv, { hubMode });
  return Response.json({ ok: true, config });
}

export async function handleTelegramModelConfigRequest(
  req: Request,
  secretToken?: string,
): Promise<Response> {
  let raw: string;
  try {
    raw = await verifyTelegramRequest(req, { secretToken });
  } catch {
    return errorResponse(401, "unauthorized", "unauthorized");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return errorResponse(400, "invalid_json", "invalid JSON");
  }
  if (!isRecord(parsed))
    return errorResponse(400, "invalid_request", "body must be an object");
  const hubMode = isHubMode();
  const envPath = coreEnvPath();
  try {
    const action = parsed.action;
    if (action === "get") return await handleGet(envPath, hubMode);
    if (action === "save") return await handleSave(parsed, envPath, hubMode);
    const env = await readCoreEnv(envPath);
    if (action === "list-models")
      return await handleListModels(parsed, env, hubMode);
    if (action === "check-key")
      return await handleCheckKey(parsed, env, hubMode);
    return errorResponse(400, "invalid_action", "unknown action");
  } catch (error) {
    if (error instanceof ModelConfigError) {
      const status = error.status ?? 500;
      return errorResponse(status, error.code, error.message);
    }
    // Keep unexpected failures secret-free: never echo raw error bodies or keys.
    return errorResponse(500, "internal_error", "unexpected model-config error");
  }
}
