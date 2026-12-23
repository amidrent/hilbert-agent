/* eslint-disable @typescript-eslint/no-floating-promises, @typescript-eslint/require-await -- Node owns registration; test doubles return promises. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  handleTelegramModelConfigRequest,
  TELEGRAM_MODEL_CONFIG_ROUTE,
} from "./telegram-model-config-route.ts";

const SECRET = "route-secret";

function fixture(t: TestContext, envText: string) {
  const dir = mkdtempSync(join(tmpdir(), "model-config-route-"));
  const envPath = join(dir, "hilbert.env");
  const pollPath = join(dir, "poll.env");
  writeFileSync(envPath, envText, { mode: 0o600 });
  writeFileSync(pollPath, "TELEGRAM_BOT_TOKEN=1:poll\n", { mode: 0o600 });
  const previous = {
    IVA_ENV_FILE: process.env.IVA_ENV_FILE,
    HILBERT_HUB_MODE: process.env.HILBERT_HUB_MODE,
    MODEL_PROVIDER: process.env.MODEL_PROVIDER,
    HELPER_MODEL: process.env.HELPER_MODEL,
    THINKING_EFFORT: process.env.THINKING_EFFORT,
  };
  process.env.IVA_ENV_FILE = envPath;
  delete process.env.HILBERT_HUB_MODE;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, envPath, pollPath };
}

async function call(
  body: unknown,
  { secret = SECRET, raw = false }: { secret?: string; raw?: boolean } = {},
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const request = new Request(`http://127.0.0.1${TELEGRAM_MODEL_CONFIG_ROUTE}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": secret,
    },
    body: raw ? String(body) : JSON.stringify(body),
  });
  const response = await handleTelegramModelConfigRequest(request, SECRET);
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* unauthorized/invalid bodies may be plain */
  }
  return { status: response.status, json, text };
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

void test("route rejects missing/wrong secret, invalid JSON, unknown actions", async (t) => {
  fixture(t, "MODEL_PROVIDER=opencode\nOPENCODE_MODEL=deepseek-v4.1-flash\n");
  const unauthorized = await call({ action: "get" }, { secret: "wrong" });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.json.ok, false);
  assert.equal(unauthorized.json.code, "unauthorized");
  const invalid = await call("{bad", { raw: true });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.code, "invalid_json");
  const unknown = await call({ action: "nope" });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.json.code, "invalid_action");
});

void test("get is file-only, hub-filtered, and secret-free (hasKey booleans only)", async (t) => {
  const { envPath } = fixture(
    t,
    [
      "MODEL_PROVIDER=opencode",
      "OPENCODE_MODEL=deepseek-v4.1-flash",
      "OPENCODE_API_KEY=sk-very-secret",
      "HELPER_MODEL=kimi-k3",
      "THINKING_EFFORT=high",
      "SEARCH_PROVIDER=tavily",
      "TAVILY_API_KEY=tv-secret",
    ].join("\n") + "\n",
  );
  process.env.HILBERT_HUB_MODE = "1";
  process.env.MODEL_PROVIDER = "ollama";
  process.env.HELPER_MODEL = "stale-process";
  const response = await call({ action: "get" });
  assert.equal(response.status, 200);
  const config = response.json.config as Record<string, unknown>;
  assert.equal(config.hubMode, true);
  assert.equal(config.provider, "opencode");
  assert.equal(config.providerLabel, "opencode");
  assert.equal(config.providerIsValid, true);
  assert.equal(config.model, "deepseek-v4.1-flash");
  assert.equal(config.helperModel, "kimi-k3");
  assert.equal(config.effort, "high");
  assert.equal(config.line, "OpenCode · deepseek-v4.1-flash");
  assert.equal(typeof config.contextWindow, "number");
  assert.equal(config.searchProvider, "tavily");
  assert.equal(config.searchHasKey, true);
  const providers = config.availableProviders as Array<{ id: string; hasKey: boolean }>;
  assert.deepEqual(providers.map((p) => p.id), ["opencode", "openrouter", "custom"]);
  assert.equal(providers.find((p) => p.id === "opencode")?.hasKey, true);
  for (const secret of ["sk-very-secret", "tv-secret"])
    assert.equal(response.text.includes(secret), false);
  assert.equal(response.text.includes('"apiKey"'), false);
  assert.equal(readFileSync(envPath, "utf8").includes("sk-very-secret"), true);
});

void test("save is file-only: removed HELPER_MODEL and THINKING_EFFORT never resurrect from stale process.env", async (t) => {
  const { envPath } = fixture(
    t,
    [
      "MODEL_PROVIDER=opencode",
      "OPENCODE_MODEL=deepseek-v4.1-flash",
      "OPENCODE_API_KEY=sk-test",
      "HELPER_MODEL=stale-helper",
      "THINKING_EFFORT=high",
    ].join("\n") + "\n",
  );
  process.env.MODEL_PROVIDER = "opencode";
  process.env.HELPER_MODEL = "resurrected-helper";
  process.env.THINKING_EFFORT = "high";
  t.mock.method(globalThis, "fetch", async () =>
    jsonResponse({ data: [{ id: "deepseek-v4.1-flash" }] }),
  );
  process.env.HILBERT_HUB_MODE = "1";
  const removed = await call({
    action: "save",
    flow: "model",
    provider: "opencode",
    model: "deepseek-v4.1-flash",
    effort: null,
    helperSame: true,
  });
  assert.equal(removed.status, 200, removed.text);
  const savedFile = readFileSync(envPath, "utf8");
  assert.equal(savedFile.includes("HELPER_MODEL"), false);
  assert.equal(savedFile.includes("THINKING_EFFORT"), false);
  assert.equal(statSync(envPath).mode & 0o777, 0o600);
  const after = await call({ action: "get" });
  const config = after.json.config as Record<string, unknown>;
  assert.equal(config.helperModel, null);
  assert.equal(config.effort, null);
  // Even with stale process.env values still set, get remains file-only.
  assert.equal(process.env.HELPER_MODEL, "resurrected-helper");
  assert.equal(process.env.THINKING_EFFORT, "high");
});

void test("poll.env is never touched by get/list-models/check-key/save", async (t) => {
  const { envPath, pollPath } = fixture(
    t,
    [
      "MODEL_PROVIDER=custom",
      "CUSTOM_MODEL=vendor/model",
      "CUSTOM_BASE_URL=https://api.example.com/v1",
      "CUSTOM_API_KEY=custom-secret",
    ].join("\n") + "\n",
  );
  const before = readFileSync(pollPath, "utf8");
  process.env.HILBERT_HUB_MODE = "1";
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/chat/completions")) return jsonResponse({ choices: [{ message: { content: "ok" } }] });
    if (url.endsWith("/key")) return jsonResponse({ data: {} });
    return jsonResponse({ data: [{ id: "vendor/model" }] });
  });
  await call({ action: "get" });
  await call({ action: "list-models", provider: "custom" });
  await call({ action: "check-key", provider: "custom", key: "custom-secret" });
  const saved = await call({
    action: "save",
    flow: "model",
    provider: "custom",
    model: "vendor/model",
    effort: "low",
  });
  assert.equal(saved.status, 200, saved.text);
  assert.match(readFileSync(envPath, "utf8"), /THINKING_EFFORT=low/u);
  assert.equal(readFileSync(pollPath, "utf8"), before);
});

void test("hub allowlist rejects non-HTTP/CLI providers with 400 before any probe", async (t) => {
  fixture(t, "MODEL_PROVIDER=opencode\nOPENCODE_MODEL=deepseek-v4.1-flash\n");
  process.env.HILBERT_HUB_MODE = "1";
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    assert.fail("disallowed provider must not reach network"),
  );
  for (const provider of ["ollama", "antigravity", "claude", "codex"]) {
    for (const action of [
      { action: "list-models", provider },
      { action: "check-key", provider, key: "secret-key" },
      { action: "save", flow: "model", provider, model: "m", effort: null },
    ]) {
      const res = await call(action);
      assert.equal(res.status, 400, provider);
      assert.equal(res.json.ok, false);
      assert.equal(res.json.code, "disallowed_provider");
    }
  }
  assert.equal(fetchMock.mock.callCount(), 0);
});

void test("save rejects banned models for both model and helperModel", async (t) => {
  fixture(t, "MODEL_PROVIDER=opencode\nOPENCODE_MODEL=deepseek-v4.1-flash\nOPENCODE_API_KEY=sk\n");
  process.env.HILBERT_HUB_MODE = "1";
  for (const banned of ["deepseek-v4-pro", "opencode-go/deepseek-v4-pro"]) {
    const res = await call({
      action: "save",
      flow: "model",
      provider: "opencode",
      model: banned,
      effort: null,
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.code, "banned_model");
  }
  t.mock.method(globalThis, "fetch", async () =>
    jsonResponse({ data: [{ id: "deepseek-v4.1-flash" }] }),
  );
  const helper = await call({
    action: "save",
    flow: "model",
    provider: "opencode",
    model: "deepseek-v4.1-flash",
    helperModel: "opencode-go/deepseek-v4-pro",
    effort: null,
  });
  assert.equal(helper.status, 400);
  assert.equal(helper.json.code, "banned_model");
});

void test("custom in hub mode requires HTTPS base and non-empty key; key is never echoed on errors", async (t) => {
  fixture(t, "MODEL_PROVIDER=custom\nCUSTOM_MODEL=old\nCUSTOM_BASE_URL=https://api.example.com/v1\nCUSTOM_API_KEY=secret-key\n");
  process.env.HILBERT_HUB_MODE = "1";
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("bad-key")) return jsonResponse({}, 401);
    return jsonResponse({}, 401);
  });
  const insecure = await call({
    action: "save",
    flow: "model",
    provider: "custom",
    model: "vendor/model",
    base: "http://insecure.example.com/v1",
    key: "secret-key",
    effort: null,
  });
  assert.equal(insecure.status, 400);
  assert.equal(insecure.json.code, "invalid_base");
  assert.equal(insecure.text.includes("secret-key"), false);
  const noKey = await call({
    action: "save",
    flow: "model",
    provider: "custom",
    model: "vendor/model",
    base: "https://api.example.com/v1",
    dropKey: true,
    effort: null,
  });
  assert.equal(noKey.status, 400);
  assert.equal(noKey.json.code, "missing_key");
  const check = await call({
    action: "check-key",
    provider: "custom",
    key: "super-secret-key",
  });
  assert.equal(check.status, 502);
  assert.equal(check.json.code, "auth_rejected");
  assert.equal(check.text.includes("super-secret-key"), false);
});

void test("provider switch clears HELPER_MODEL; list-models strips banned and errors never echo keys", async (t) => {
  const { envPath } = fixture(
    t,
    [
      "MODEL_PROVIDER=custom",
      "CUSTOM_MODEL=old",
      "CUSTOM_BASE_URL=https://api.example.com/v1",
      "CUSTOM_API_KEY=secret-a",
      "HELPER_MODEL=stale-helper",
      "OPENCODE_API_KEY=secret-b",
    ].join("\n") + "\n",
  );
  process.env.HILBERT_HUB_MODE = "1";
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("opencode.ai")) {
      return jsonResponse({
        data: [{ id: "deepseek-v4-pro" }, { id: "deepseek-v4.1-flash" }],
      });
    }
    throw new TypeError("fetch failed");
  });
  const listed = await call({
    action: "list-models",
    provider: "opencode",
    key: "user-supplied-secret",
  });
  assert.equal(listed.status, 200, listed.text);
  assert.deepEqual(
    (listed.json.models as Array<{ id: string }>).map((m) => m.id),
    ["deepseek-v4.1-flash"],
  );
  assert.equal(listed.text.includes("user-supplied-secret"), false);
  const saved = await call({
    action: "save",
    flow: "model",
    provider: "opencode",
    model: "deepseek-v4.1-flash",
    effort: null,
  });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(readFileSync(envPath, "utf8").includes("HELPER_MODEL"), false);
  const failedList = await call({
    action: "list-models",
    provider: "custom",
    key: "user-supplied-secret",
  });
  assert.equal(failedList.status, 502);
  assert.equal(failedList.text.includes("user-supplied-secret"), false);
});

void test("get falls back to process.env only when IVA_ENV_FILE does not exist", async (t) => {
  const { dir } = fixture(t, "MODEL_PROVIDER=opencode\n");
  const missing = join(dir, "missing.env");
  process.env.IVA_ENV_FILE = missing;
  process.env.MODEL_PROVIDER = "openrouter";
  process.env.OPENROUTER_MODEL = "openai/gpt-5.1";
  t.after(() => {
    delete process.env.MODEL_PROVIDER;
    delete process.env.OPENROUTER_MODEL;
  });
  const response = await call({ action: "get" });
  assert.equal(response.status, 200);
  const config = response.json.config as Record<string, unknown>;
  assert.equal(config.provider, "openrouter");
  assert.equal(config.model, "openai/gpt-5.1");
});
