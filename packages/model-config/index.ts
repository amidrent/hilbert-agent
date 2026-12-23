// Shared, authored-tree-safe model configuration primitives.
//
// This package is the single seam between the authored Core tree
// (`agent/lib/telegram-model-config-route.ts`) and the CLI/poller half
// (`scripts/lib/env-file.ts`, `scripts/poller/*`). It must never import from
// `agent/` or `scripts/` (see scripts/authored-tree-guard.test.ts): eve bundles
// `agent/` alone, while the poller runs without the authored tree at all.
//
// It owns:
//   - file-only `.env` parsing and atomic writing;
//   - the hub-mode provider allowlist and D-150 banned-model list;
//   - HTTP provider catalog/key/selection probes (`opencode`, `openrouter`, `custom`);
//   - secret-free model summary/view formatting used by Core's loopback API.
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  openSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { providerContextWindow } from "../context-window/index.ts";
import { resolveOpenCodeProtocol } from "../opencode-protocol/index.ts";
import {
  CANONICAL_REASONING_EFFORTS,
  FALLBACK_REASONING_EFFORTS,
} from "../reasoning-levels/index.ts";

export type EnvValues = Record<string, string>;
export type EnvLike = Readonly<Record<string, string | undefined>>;

// ── .env file primitives (file-only) ─────────────────────────────────────────

// Locator, not a parser: upsertEnv edits lines in place and needs to know which line
// carries which key. Values are never read out of it — that is parseEnv's job alone.
const KEY_LINE_RE = /^\s*([A-Z0-9_]+)\s*=/;

export type EnvValueRejection =
  | "newline"
  | "control"
  | "non-ascii"
  | "special"
  | "edge-space";

export const ENV_VALUE_PROBLEM: Record<EnvValueRejection, string> = {
  newline: "a newline",
  control: "a control character (or NUL)",
  "non-ascii": "a character outside ASCII",
  special: "one of # \" ' ` \\",
  "edge-space": "a leading or trailing space",
};

export interface AtomicWriteHooks {
  beforeRename?: (temporaryPath: string) => void;
  beforeDirectorySync?: (parentPath: string) => void;
}

interface DurabilityError extends Error {
  code: "EENV_DURABILITY";
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (error as { code?: unknown } | null | undefined)?.code === code;
}

/** Parse .env text → {KEY: value}, exactly as the agent process will see it. */
export function parseEnvText(text: unknown): EnvValues {
  return { ...parseEnv(String(text)) } as EnvValues;
}

export function envValueRejection(value: string): EnvValueRejection | null {
  return (
    textRejection(value) ??
    (/["'`#\\]/u.test(value) ? "special" : null) ??
    (/^[ \t]|[ \t]$/u.test(value) ? "edge-space" : null)
  );
}

function textRejection(value: string): EnvValueRejection | null {
  if (/[\n\r]/u.test(value)) return "newline";
  // eslint-disable-next-line no-control-regex -- control characters are the subject here.
  if (/[\u0000-\u001f\u007f]/u.test(value)) return "control";
  if (/[^\u0020-\u007e]/u.test(value)) return "non-ascii";
  return null;
}

const FULLY_QUOTED = /^[ \t]*(?:"([^"\\]*)"|'([^']*)')[ \t]*$/u;

export function quotedEnvValue(raw: string): string | null {
  const match = FULLY_QUOTED.exec(raw);
  return match ? (match[1] ?? match[2] ?? "") : null;
}

export function envLineRejection(raw: string): EnvValueRejection | null {
  const quoted = quotedEnvValue(raw);
  return quoted === null ? envValueRejection(raw) : textRejection(quoted);
}

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;

export function envKeyProblem(key: string): string | null {
  return KEY_RE.test(key) ? null : "a name the service cannot use";
}

/** One `.env` line both `node --env-file` and systemd `EnvironmentFile=` read identically. */
export function formatEnvLine(key: string, value: string): string {
  if (envKeyProblem(key))
    throw new Error(`env key ${JSON.stringify(key)} is not a name`);
  const rejection = envValueRejection(value);
  if (rejection)
    throw new Error(
      `env value for ${key} has ${ENV_VALUE_PROBLEM[rejection]}: .env cannot hold it the same way for the service and the CLI`,
    );
  return `${key}=${value}`;
}

export function ambiguousEnvLines(
  text: string,
): Array<{ key: string; problem: string }> {
  const found: Array<{ key: string; problem: string }> = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (/^\s*(#|;|$)/u.test(line)) continue;
    const match = /^\s*(?:export\s+)?([^\s=]+)\s*=(.*)$/u.exec(line);
    if (!match) continue;
    const [, key, raw] = match;
    const rejection = envLineRejection(raw);
    const problem =
      envKeyProblem(key) ??
      (rejection === null ? null : ENV_VALUE_PROBLEM[rejection]);
    if (problem) found.push({ key, problem });
  }
  return found;
}

/** Read .env into {KEY: value}; {} when the file is missing. */
export async function readEnvValues(path: string): Promise<EnvValues> {
  try {
    return parseEnvText(await readFile(path, "utf8"));
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return {};
    throw error;
  }
}

function throughLink(path: string): string {
  try {
    return lstatSync(path).isSymbolicLink()
      ? resolve(dirname(path), readlinkSync(path))
      : path;
  } catch {
    return path;
  }
}

/**
 * Replace an env file atomically. The replacement is a unique 0600 file in the
 * same directory, fsynced before rename and with the parent directory fsynced
 * after rename so the swap survives a crash.
 */
export function writeEnvAtomicSync(
  linkOrPath: string,
  text: unknown,
  { beforeRename, beforeDirectorySync }: AtomicWriteHooks = {},
): void {
  const path = throughLink(linkOrPath);
  if (existsSync(path)) chmodSync(path, 0o600);
  const parent = dirname(path);
  const tmp = join(
    parent,
    `.${basename(path)}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`,
  );
  try {
    const fileFd = openSync(tmp, "wx", 0o600);
    try {
      fchmodSync(fileFd, 0o600);
      writeFileSync(fileFd, String(text), "utf8");
      fsyncSync(fileFd);
    } finally {
      closeSync(fileFd);
    }
    beforeRename?.(tmp);
    renameSync(tmp, path);

    try {
      beforeDirectorySync?.(parent);
      const directoryFd = openSync(parent, "r");
      try {
        fsyncSync(directoryFd);
      } finally {
        closeSync(directoryFd);
      }
    } catch (cause) {
      const error = new Error(
        `env file was replaced, but parent directory fsync failed; new bytes are live and crash durability is unconfirmed: ${(cause as Error).message}`,
        { cause },
      ) as DurabilityError;
      error.code = "EENV_DURABILITY";
      throw error;
    }
  } catch (error) {
    try {
      rmSync(tmp);
    } catch {
      // Failure to remove a missing or inaccessible temp file must preserve the original error.
    }
    throw error;
  }
}

// Upsert keys in .env: updates = {KEY: string | null} (null ⇒ drop the line).
// First matching line is replaced in place, duplicates are dropped, missing keys are
// appended at the end. The write is atomic and every resulting .env is 0600.
export async function upsertEnv(
  path: string,
  updates: Record<string, string | null>,
): Promise<void> {
  let text = "";
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) throw error;
  }
  const lines = text.length ? text.split("\n") : [];
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const pending = new Map<string, string | null>(
    Object.entries(updates).map(([k, v]) => [
      k,
      v == null ? null : String(v).trim(),
    ]),
  );
  const out: string[] = [];
  for (const line of lines) {
    const m = line.match(KEY_LINE_RE);
    const k = m?.[1];
    if (k && pending.has(k)) {
      const v = pending.get(k)!;
      pending.delete(k);
      if (v !== null) out.push(formatEnvLine(k, v));
      continue;
    }
    if (k && k in updates && !pending.has(k)) continue;
    out.push(line);
  }
  for (const [k, v] of pending) if (v !== null) out.push(formatEnvLine(k, v));
  writeEnvAtomicSync(path, out.join("\n") + "\n");
}

// ── Hub allowlist & D-150 banned models ──────────────────────────────────────

export const HUB_ALLOWED_PROVIDERS = [
  "opencode",
  "openrouter",
  "custom",
] as const;
export type HubAllowedProvider = (typeof HUB_ALLOWED_PROVIDERS)[number];

export const BANNED_MODELS = [
  "deepseek-v4-pro",
  "opencode-go/deepseek-v4-pro",
] as const;

/** True for the D-150 banned model IDs, case-insensitive and trimmed. */
export function isBannedModel(id: unknown): boolean {
  if (typeof id !== "string") return false;
  const normalized = id.trim().toLowerCase();
  return (BANNED_MODELS as readonly string[]).includes(normalized);
}

export function isHubAllowedProvider(id: unknown): id is HubAllowedProvider {
  return (
    typeof id === "string" &&
    (HUB_ALLOWED_PROVIDERS as readonly string[]).includes(id)
  );
}

/** Exact literal env-value class enforced by `check-prod-env.sh` line 73. */
export function isValidEnvLiteralValue(value: unknown): boolean {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9_.,:@+=/-]+$/u.test(value)
  );
}

/**
 * Exact hub-mode model id rule enforced by `check-prod-env.sh --hub-mode`:
 * 1..128 chars from the literal id class, never a D-150 banned model.
 */
export function isValidHubModelId(id: unknown): boolean {
  return (
    typeof id === "string" &&
    /^[A-Za-z0-9._:/-]{1,128}$/u.test(id) &&
    !isBannedModel(id)
  );
}

/**
 * HTTPS-only endpoint validation matching `check-prod-env.sh --hub-mode`:
 * no credentials (userinfo), query string, fragment, percent-escapes or
 * non-literal env characters; raw-host DNS label checks plus full dotted-quad
 * IPv4 validation so numeric/hex/octal shorthands (`127.1`, `0x7f000001`,
 * `2130706433`, `0177.0.0.1`) cannot smuggle a URL parser reinterpretation.
 */
export function isValidHttpsBaseUrl(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  if (raw !== raw.trim()) return false;
  if (!isValidEnvLiteralValue(raw)) return false;
  if (/[?#%@]/u.test(raw)) return false;
  const match =
    /^https:\/\/([a-zA-Z0-9.-]+)(?::([0-9]{1,5}))?(\/.*)?$/u.exec(raw);
  if (!match) return false;
  const host = match[1];
  const port = match[2] ?? "443";
  if (host.length > 253) return false;
  const labels = host.split(".");
  for (const label of labels) {
    if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/u.test(label))
      return false;
  }
  const last = labels[labels.length - 1] ?? "";
  if (/^(?:[0-9]+|0[xX][a-fA-F0-9]*)$/u.test(last)) {
    const octet = "(?:0|[1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-5])";
    if (!new RegExp(`^${octet}(?:\\.${octet}){3}$`, "u").test(host))
      return false;
  }
  const portNumber = Number(port);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65_535)
    return false;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password) return false;
  } catch {
    return false;
  }
  return true;
}

// ── Shared model provider metadata & safe summaries ──────────────────────────

export const MODEL_PROVIDER_IDS = [
  "ollama",
  "opencode",
  "codex",
  "claude",
  "antigravity",
  "openrouter",
  "custom",
] as const;
export type ModelProviderId = (typeof MODEL_PROVIDER_IDS)[number];

export type ProviderAuthKind = "key" | "oauth" | "key-optional" | "cli";

export interface ModelProviderMeta {
  readonly id: ModelProviderId;
  readonly label: string;
  readonly summaryLabel: string;
  readonly auth: ProviderAuthKind;
  readonly base?: string;
  readonly baseVar: string | null;
  readonly keyVar: string | null;
  readonly modelVar: string;
  readonly def: string | null;
  readonly models: readonly string[];
  readonly supportsReasoning: boolean;
}

export const MODEL_PROVIDER_META: Readonly<
  Record<ModelProviderId, ModelProviderMeta>
> = {
  ollama: {
    id: "ollama",
    label: "Ollama Cloud",
    summaryLabel: "Ollama",
    auth: "key",
    base: "https://ollama.com/v1",
    baseVar: null,
    keyVar: "OLLAMA_API_KEY",
    modelVar: "OLLAMA_MODEL",
    def: "deepseek-v4-flash",
    models: [
      "deepseek-v4-flash",
      "kimi-k3",
      "glm-5.2",
      "minimax-m3",
      "gemma4:31b",
      "gpt-oss:120b",
    ],
    supportsReasoning: true,
  },
  opencode: {
    id: "opencode",
    label: "OpenCode Go",
    summaryLabel: "OpenCode",
    auth: "key",
    base: "https://opencode.ai/zen/go/v1",
    baseVar: null,
    keyVar: "OPENCODE_API_KEY",
    modelVar: "OPENCODE_MODEL",
    def: "deepseek-v4.1-flash",
    models: [
      "deepseek-v4-flash",
      "deepseek-v4.1-flash",
      "kimi-k3",
      "kimi-k2.7-code",
      "glm-5.2",
      "minimax-m3",
      "qwen3.7-max",
      "grok-4.5",
    ],
    supportsReasoning: true,
  },
  codex: {
    id: "codex",
    label: "OpenAI (подписка)",
    summaryLabel: "OpenAI",
    auth: "oauth",
    baseVar: null,
    keyVar: null,
    modelVar: "CODEX_MODEL",
    def: "gpt-5.5",
    models: ["gpt-5.5", "gpt-6-sol", "gpt-6-luna", "gpt-6.1-sol", "gpt-6.3-astra"],
    supportsReasoning: true,
  },
  claude: {
    id: "claude",
    label: "Claude (подписка)",
    summaryLabel: "Claude",
    auth: "cli",
    baseVar: null,
    keyVar: null,
    modelVar: "CLAUDE_MODEL",
    def: "claude-fable-5-2",
    models: [
      "claude-fable-5-2",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
    ],
    supportsReasoning: true,
  },
  antigravity: {
    id: "antigravity",
    label: "Antigravity (Gemini ACP)",
    summaryLabel: "Antigravity",
    auth: "cli",
    baseVar: null,
    keyVar: null,
    modelVar: "ANTIGRAVITY_MODEL",
    def: "gemini-4-neon",
    models: ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"],
    supportsReasoning: true,
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    summaryLabel: "OpenRouter",
    auth: "key",
    base: "https://openrouter.ai/api/v1",
    baseVar: null,
    keyVar: "OPENROUTER_API_KEY",
    modelVar: "OPENROUTER_MODEL",
    def: "openai/gpt-5.1",
    models: [
      "openai/gpt-5.1",
      "anthropic/claude-sonnet-5.5",
      "google/gemini-2.5-pro",
      "google/gemini-2.5-flash",
      "deepseek/deepseek-chat",
      "moonshotai/kimi-k3",
    ],
    supportsReasoning: false,
  },
  custom: {
    id: "custom",
    label: "Custom API",
    summaryLabel: "Custom",
    auth: "key-optional",
    baseVar: "CUSTOM_BASE_URL",
    keyVar: "CUSTOM_API_KEY",
    modelVar: "CUSTOM_MODEL",
    def: null,
    models: [],
    supportsReasoning: false,
  },
};

export function isModelProviderId(value: unknown): value is ModelProviderId {
  return (
    typeof value === "string" &&
    (MODEL_PROVIDER_IDS as readonly string[]).includes(value)
  );
}

export function providerMeta(id: string | undefined): ModelProviderMeta | undefined {
  return isModelProviderId(id) ? MODEL_PROVIDER_META[id] : undefined;
}

/** Same rule as scripts/lib/model-catalog.ts `catalogModel`. */
export function catalogModelFor(
  providerId: string,
  env: EnvLike,
): string | undefined {
  const meta = providerMeta(providerId);
  if (!meta) return undefined;
  const configured = (env[meta.modelVar] ?? "").trim();
  const stripped =
    providerId === "opencode"
      ? configured.replace(/^opencode-go\//u, "")
      : configured;
  return stripped || meta.def || undefined;
}

export function providerBaseFor(
  meta: ModelProviderMeta,
  env: EnvLike = {},
): string | undefined {
  if (!meta.baseVar) return meta.base;
  const raw = (env[meta.baseVar] ?? "").trim().replace(/\/+$/u, "");
  return raw || undefined;
}

export function providerSupportsReasoning(providerId: string): boolean {
  return providerMeta(providerId)?.supportsReasoning ?? false;
}

export function providerFallbackReasoningLevels(providerId: string): string[] {
  return providerSupportsReasoning(providerId)
    ? [...FALLBACK_REASONING_EFFORTS]
    : [];
}

export function adjustableThinkingFor(
  providerId: string,
  env: EnvLike,
): boolean {
  if (!providerSupportsReasoning(providerId)) return false;
  if (providerId !== "opencode") return true;
  try {
    return resolveOpenCodeProtocol(env.OPENCODE_PROTOCOL) === "chat-completions";
  } catch {
    return false;
  }
}

export interface ModelSummary {
  provider: string;
  model: string;
  contextWindow: number | null;
  line: string;
}

/**
 * Display-only model and context window using the runtime's exact model rule.
 * Unknown provider names are shown as `invalid (<raw>)` — never collapsed into a
 * working provider. Unlike summary formatting, an invalid `*_CONTEXT_WINDOW`
 * override propagates `ContextWindowConfigurationError` as the runtime does.
 */
export function modelSummaryFor(env: EnvLike = process.env): ModelSummary {
  const id = env.MODEL_PROVIDER ?? "opencode";
  const meta = providerMeta(id);
  const label = meta ? meta.summaryLabel : `invalid (${id})`;
  const model = meta ? (catalogModelFor(id, env) ?? "?") : "?";
  const contextWindow = meta
    ? providerContextWindow(id, model === "?" ? (meta.def ?? "") : model, env)
    : null;
  return {
    provider: label,
    model,
    contextWindow,
    line: `${label} · ${model}`,
  };
}

export const SAFE_MODEL_SUMMARY_LINE = "OpenCode · deepseek-v4.1-flash";
export const SAFE_MODEL_SUMMARY = Object.freeze({
  provider: "OpenCode",
  model: "deepseek-v4.1-flash",
  contextWindow: 131_072,
  line: SAFE_MODEL_SUMMARY_LINE,
});

const SEARCH_KEY_VARS: Readonly<Record<string, string>> = {
  tavily: "TAVILY_API_KEY",
  brave: "BRAVE_API_KEY",
  exa: "EXA_API_KEY",
  parallel: "PARALLEL_API_KEY",
};

export interface AvailableProviderView {
  id: ModelProviderId;
  label: string;
  auth: ProviderAuthKind;
  hasKey: boolean;
  base?: string;
  baseVar: string | null;
  keyVar: string | null;
  modelVar: string;
}

export interface ModelConfigView {
  hubMode: boolean;
  provider: ModelProviderId;
  providerIsValid: boolean;
  providerLabel: string;
  providerDisplayName: string;
  model: string;
  helperModel: string | null;
  effort: string | null;
  contextWindow: number;
  adjustableThinking: boolean;
  line: string;
  availableProviders: AvailableProviderView[];
  searchProvider: string;
  searchHasKey: boolean;
}

export function availableProvidersFor(
  env: EnvLike,
  hubMode: boolean,
): AvailableProviderView[] {
  const ids = hubMode ? HUB_ALLOWED_PROVIDERS : MODEL_PROVIDER_IDS;
  return ids.map((id) => {
    const meta = MODEL_PROVIDER_META[id];
    const base = providerBaseFor(meta, env);
    const hasKey = Boolean(meta.keyVar && (env[meta.keyVar] ?? "").trim());
    return {
      id,
      label: meta.label,
      auth: meta.auth,
      hasKey,
      ...(base ? { base } : {}),
      baseVar: meta.baseVar,
      keyVar: meta.keyVar,
      modelVar: meta.modelVar,
    };
  });
}

/** Secret-free model configuration view shared by Core `get` and poller fallbacks. */
export function buildModelConfigView(
  env: EnvLike,
  { hubMode = false }: { hubMode?: boolean } = {},
): ModelConfigView {
  const configured = env.MODEL_PROVIDER ?? "opencode";
  const meta = providerMeta(configured);
  const providerIsValid = Boolean(meta);
  const provider: ModelProviderId = meta ? meta.id : "opencode";
  const activeMeta = MODEL_PROVIDER_META[provider];
  const model = meta
    ? (catalogModelFor(configured, env) ?? "?")
    : "?";
  const adjustableThinking = adjustableThinkingFor(provider, env);
  const rawEffort = (env.THINKING_EFFORT ?? "").trim().toLowerCase();
  const effort =
    adjustableThinking &&
    (CANONICAL_REASONING_EFFORTS as readonly string[]).includes(rawEffort)
      ? rawEffort
      : null;
  const contextWindow = providerContextWindow(
    provider,
    model === "?" ? (activeMeta.def ?? "") : model,
    env,
  );
  const summary = modelSummaryFor(env);
  const helperRaw = (env.HELPER_MODEL ?? "").trim();
  const searchProviderCandidate = env.SEARCH_PROVIDER;
  const searchProvider =
    typeof searchProviderCandidate === "string" &&
    Object.hasOwn(SEARCH_KEY_VARS, searchProviderCandidate)
      ? searchProviderCandidate
      : "tavily";
  const searchKeyVar = SEARCH_KEY_VARS[searchProvider];
  return {
    hubMode,
    provider,
    providerIsValid,
    providerLabel: providerIsValid ? provider : `invalid (${configured})`,
    providerDisplayName: activeMeta.label,
    model,
    helperModel: helperRaw || null,
    effort,
    contextWindow,
    adjustableThinking,
    line: summary.line,
    availableProviders: availableProvidersFor(env, hubMode),
    searchProvider,
    searchHasKey: Boolean(searchKeyVar && (env[searchKeyVar] ?? "").trim()),
  };
}

// ── HTTP providers: catalog, key probe, selection validation ─────────────────

export interface ModelOption {
  id: string;
  label?: string;
  reasoningLevels: string[];
}

export class ModelConfigError extends Error {
  declare readonly code: string;
  declare readonly status: number | undefined;
  declare readonly cause: unknown;

  constructor(
    code: string,
    message: string,
    { status, cause }: { status?: number; cause?: unknown } = {},
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ModelConfigError";
    this.code = code;
    this.status = status;
    if (cause !== undefined) this.cause = cause;
  }
}

const FETCH_TIMEOUT_MS = 10_000;
const HTTP_PROVIDERS = new Set(["opencode", "openrouter", "custom"]);

export interface HttpProbeOptions {
  key?: string;
  base?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  opencodeProtocol?: string;
}

function requireHttpProvider(provider: unknown): ModelProviderId {
  if (typeof provider !== "string" || !HTTP_PROVIDERS.has(provider))
    throw new ModelConfigError(
      "unsupported_provider",
      "provider is not an HTTP provider",
      { status: 400 },
    );
  return provider as ModelProviderId;
}

function endpointFor(provider: ModelProviderId, base?: string): string {
  const meta = MODEL_PROVIDER_META[provider];
  const endpoint = (base ?? meta.base ?? "").trim().replace(/\/+$/u, "");
  if (!endpoint)
    throw new ModelConfigError(
      "base_missing",
      `${meta.baseVar ?? "base"} is not set`,
      { status: 400 },
    );
  return endpoint;
}

function httpModels(provider: ModelProviderId, options: HttpProbeOptions = {}) {
  const meta = MODEL_PROVIDER_META[provider];
  const reasoningLevels = providerFallbackReasoningLevels(provider);
  if (provider === "openrouter") {
    return meta.models
      .filter((id) => !isBannedModel(id))
      .map((id) => ({ id, reasoningLevels: [...reasoningLevels] }));
  }
  return null;
}

function validCatalogOptions(
  provider: ModelProviderId,
  entries: unknown,
): ModelOption[] {
  if (!Array.isArray(entries))
    throw new ModelConfigError(
      "catalog_invalid",
      "provider returned a malformed model catalog",
      { status: 502 },
    );
  const seen = new Set<string>();
  const options: ModelOption[] = [];
  for (const value of entries as unknown[]) {
    const entry =
      value !== null && typeof value === "object"
        ? (value as Record<string, unknown>)
        : null;
    const id = entry && typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id)
      throw new ModelConfigError(
        "catalog_invalid",
        "provider returned a malformed model entry",
        { status: 502 },
      );
    if (seen.has(id) || isBannedModel(id)) continue;
    seen.add(id);
    options.push({
      id,
      reasoningLevels: providerFallbackReasoningLevels(provider),
    });
  }
  if (!options.length)
    throw new ModelConfigError(
      "catalog_invalid",
      "provider returned an empty model catalog",
      { status: 502 },
    );
  return options.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Fetch the selectable model catalog for an HTTP provider. OpenRouter keeps its
 * curated static catalog (300+ live slugs do not fit inline buttons); OpenCode
 * and custom endpoints are queried live at `{endpoint}/models`.
 */
export async function fetchHttpModelOptions(
  provider: string,
  options: HttpProbeOptions = {},
): Promise<ModelOption[]> {
  const id = requireHttpProvider(provider);
  const staticOptions = httpModels(id, options);
  if (staticOptions) return staticOptions;
  const endpoint = endpointFor(id, options.base);
  const fetchFn = options.fetchFn ?? fetch;
  const headers: Record<string, string> = {};
  const key = options.key ?? "";
  if (key) headers.Authorization = `Bearer ${key}`;
  let response: Response;
  try {
    response = await fetchFn(`${endpoint}/models`, {
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? FETCH_TIMEOUT_MS),
    });
  } catch (cause) {
    throw new ModelConfigError(
      "catalog_unavailable",
      "couldn't load the live model catalog",
      { status: 502, cause },
    );
  }
  if (response.status === 401 || response.status === 403)
    throw new ModelConfigError(
      "auth_rejected",
      `provider rejected credentials (${response.status})`,
      { status: 502 },
    );
  if (!response.ok)
    throw new ModelConfigError(
      "catalog_unavailable",
      `model catalog returned HTTP ${response.status}`,
      { status: 502 },
    );
  let body: unknown;
  try {
    body = await response.json();
  } catch (cause) {
    throw new ModelConfigError(
      "catalog_invalid",
      "provider returned invalid catalog JSON",
      { status: 502, cause },
    );
  }
  if (
    body === null ||
    typeof body !== "object" ||
    !Array.isArray((body as { data?: unknown }).data)
  )
    throw new ModelConfigError(
      "catalog_invalid",
      "provider returned a malformed model catalog",
      { status: 502 },
    );
  return validCatalogOptions(id, (body as { data: unknown[] }).data);
}

/**
 * Key validity probe: 2xx confirms the key, 401/403 is an auth rejection (400),
 * and network/timeout or any other non-2xx status is an upstream error (502).
 * Error messages are strictly secret-free.
 */
export async function checkHttpProviderKey(
  provider: string,
  key: string,
  options: HttpProbeOptions = {},
): Promise<{ ok: true }> {
  const id = requireHttpProvider(provider);
  const endpoint = endpointFor(id, options.base);
  const fetchFn = options.fetchFn ?? fetch;
  const url = id === "openrouter" ? `${endpoint}/key` : `${endpoint}/models`;
  let response: Response;
  try {
    response = await fetchFn(url, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(options.timeoutMs ?? FETCH_TIMEOUT_MS),
    });
  } catch (cause) {
    throw new ModelConfigError(
      "upstream_error",
      "couldn't verify provider credentials (network or timeout)",
      { status: 502, cause },
    );
  }
  if (response.status === 401 || response.status === 403)
    throw new ModelConfigError(
      "auth_rejected",
      `provider rejected credentials (${response.status})`,
      { status: 400 },
    );
  if (!response.ok)
    throw new ModelConfigError(
      "upstream_error",
      `provider key check failed (HTTP ${response.status})`,
      { status: 502 },
    );
  return { ok: true };
}

function validModelId(provider: unknown, model: unknown): string {
  const id = requireHttpProvider(provider);
  if (
    typeof model !== "string" ||
    !model.trim() ||
    /[\r\n]/u.test(model)
  )
    throw new ModelConfigError(
      "invalid_selection",
      "invalid provider or model selection",
      { status: 400 },
    );
  const trimmed = model.trim();
  if (isBannedModel(trimmed))
    throw new ModelConfigError(
      "banned_model",
      `model ${trimmed} is banned (D-150)`,
      { status: 400 },
    );
  if (id === "custom" && /[\r\n]/u.test(trimmed))
    throw new ModelConfigError(
      "invalid_selection",
      "invalid provider or model selection",
      { status: 400 },
    );
  return trimmed;
}

async function probeOpenRouterSelection(
  model: string,
  options: HttpProbeOptions,
): Promise<{ id: string; reasoningLevels: string[]; answered?: boolean }> {
  const endpoint = endpointFor("openrouter", options.base);
  const fetchFn = options.fetchFn ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(`${endpoint}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.key ?? ""}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "Call the ping tool." }],
        tools: [
          {
            type: "function",
            function: {
              name: "ping",
              description: "health check",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
        tool_choice: "auto",
        max_tokens: 32,
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? FETCH_TIMEOUT_MS),
    });
  } catch (cause) {
    throw new ModelConfigError(
      "catalog_unavailable",
      "OpenRouter request failed",
      { status: 502, cause },
    );
  }
  if (response.status === 401 || response.status === 403)
    throw new ModelConfigError(
      "auth_rejected",
      `OpenRouter rejected credentials (${response.status})`,
      { status: 502 },
    );
  let body: unknown;
  try {
    body = await response.json();
  } catch (cause) {
    throw new ModelConfigError(
      "catalog_invalid",
      "OpenRouter returned invalid JSON",
      { status: 502, cause },
    );
  }
  if (!response.ok) {
    const detail =
      body !== null &&
      typeof body === "object" &&
      (body as { error?: { message?: unknown } }).error &&
      typeof (body as { error: { message?: unknown } }).error.message ===
        "string"
        ? String((body as { error: { message: string } }).error.message)
        : "";
    const redacted =
      detail && options.key
        ? detail.replaceAll(options.key, "[redacted]")
        : detail;
    const reason = redacted ? `: ${redacted.slice(0, 200)}` : "";
    throw new ModelConfigError(
      "model_unavailable",
      `OpenRouter rejected model ${model}${reason}`,
      { status: 502 },
    );
  }
  const choices =
    body !== null &&
    typeof body === "object" &&
    Array.isArray((body as { choices?: unknown[] }).choices)
      ? ((body as { choices: unknown[] }).choices as unknown[])
      : [];
  const first = choices[0];
  const message =
    first !== null && typeof first === "object"
      ? (first as { message?: unknown }).message
      : undefined;
  const answered = Boolean(
    (message !== null &&
      typeof message === "object" &&
      typeof (message as { content?: unknown }).content === "string" &&
      (message as { content: string }).content.trim()) ||
      (message !== null &&
        typeof message === "object" &&
        Array.isArray((message as { tool_calls?: unknown[] }).tool_calls) &&
        (message as { tool_calls: unknown[] }).tool_calls.length),
  );
  return { id: model, reasoningLevels: [], answered };
}

async function probeOpenCodeResponses(
  model: string,
  options: HttpProbeOptions,
): Promise<{ id: string; reasoningLevels: string[]; answered?: boolean }> {
  const endpoint = endpointFor("opencode", options.base);
  const fetchFn = options.fetchFn ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(`${endpoint}/responses`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.key ?? ""}`,
        "Content-Type": "application/json",
        "user-agent": "iva/model-probe",
        "x-opencode-session": `iva-probe-${randomBytes(8).toString("hex")}`,
      },
      body: JSON.stringify({
        model,
        input: [{ role: "user", content: "Call the ping tool." }],
        tools: [
          {
            type: "function",
            name: "ping",
            description: "health check",
            parameters: { type: "object", properties: {} },
            strict: false,
          },
        ],
        max_output_tokens: 32,
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? FETCH_TIMEOUT_MS),
    });
  } catch (cause) {
    throw new ModelConfigError(
      "catalog_unavailable",
      "OpenCode Responses request failed",
      { status: 502, cause },
    );
  }
  if (!response.ok)
    throw new ModelConfigError(
      response.status === 401 || response.status === 403
        ? "auth_rejected"
        : "model_unavailable",
      `OpenCode rejected ${model} over Responses (${response.status}); check OPENCODE_PROTOCOL against Go's endpoint table; /messages is unsupported`,
      { status: 502 },
    );
  let body: unknown;
  try {
    body = await response.json();
  } catch (cause) {
    throw new ModelConfigError(
      "catalog_invalid",
      "OpenCode Responses returned invalid JSON",
      { status: 502, cause },
    );
  }
  if (
    body === null ||
    typeof body !== "object" ||
    !Array.isArray((body as { output?: unknown }).output)
  )
    throw new ModelConfigError(
      "catalog_invalid",
      "OpenCode returned an invalid Responses result",
      { status: 502 },
    );
  return {
    id: model,
    reasoningLevels: [],
    answered: (body as { output: unknown[] }).output.length > 0,
  };
}

/** Validate a model choice against the live HTTP provider catalog/probe. */
export async function validateHttpModelSelection(
  selection: {
    provider: string;
    model?: string | null;
    key?: string;
    base?: string;
    opencodeProtocol?: string;
  },
  options: { fetchFn?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ id: string; reasoningLevels: string[]; answered?: boolean }> {
  const provider = requireHttpProvider(selection.provider);
  const model = validModelId(provider, selection.model);
  const probe: HttpProbeOptions = {
    ...(selection.key === undefined ? {} : { key: selection.key }),
    ...(selection.base === undefined ? {} : { base: selection.base }),
    ...(selection.opencodeProtocol === undefined
      ? {}
      : { opencodeProtocol: selection.opencodeProtocol }),
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  };
  if (provider === "openrouter")
    return probeOpenRouterSelection(model, probe);
  if (provider === "opencode") {
    const protocol = resolveOpenCodeProtocol(selection.opencodeProtocol);
    const catalog = await fetchHttpModelOptions("opencode", probe);
    const found = catalog.find((option) => option.id === model);
    if (!found) {
      const failureStatus = probe.opencodeProtocol ? 502 : 502;
      throw new ModelConfigError(
        "model_unavailable",
        `${model} is not present in the live OpenCode Go catalog`,
        { status: failureStatus },
      );
    }
    return protocol === "responses"
      ? probeOpenCodeResponses(model, probe)
      : {
          id: found.id,
          reasoningLevels: found.reasoningLevels,
        };
  }
  // custom: GET /models may not exist at all (OpenAI compatibility does not require
  // it). An auth rejection remains a rejection; any other catalog failure accepts
  // the owner's typed model id, mirroring model-validation.ts.
  let catalog: ModelOption[];
  try {
    catalog = await fetchHttpModelOptions("custom", probe);
  } catch (error) {
    if (error instanceof ModelConfigError && error.code === "auth_rejected")
      throw error;
    return { id: model, reasoningLevels: [] };
  }
  const found = catalog.find((option) => option.id === model);
  if (!found)
    throw new ModelConfigError(
      "model_unavailable",
      `${model} is not present in the live Custom API catalog`,
      { status: 502 },
    );
  return { id: found.id, reasoningLevels: found.reasoningLevels };
}
