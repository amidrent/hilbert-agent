/* eslint-disable @typescript-eslint/no-floating-promises, @typescript-eslint/require-await -- Node owns registration; test doubles return promises. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
  assert.equal(check.status, 400);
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

void test("check-key returns 400 on auth rejection and 502 on upstream errors without echoing keys", async (t) => {
  fixture(
    t,
    [
      "MODEL_PROVIDER=opencode",
      "OPENCODE_MODEL=deepseek-v4.1-flash",
      "OPENCODE_API_KEY=sk-existing",
    ].join("\n") + "\n",
  );
  process.env.HILBERT_HUB_MODE = "1";
  let mode: "auth" | "upstream" | "network" = "auth";
  t.mock.method(globalThis, "fetch", async () => {
    if (mode === "network") throw new TypeError("fetch failed");
    return jsonResponse({}, mode === "auth" ? 401 : 500);
  });
  const cases: Array<["auth" | "upstream" | "network", number, string]> = [
    ["auth", 400, "auth_rejected"],
    ["upstream", 502, "upstream_error"],
    ["network", 502, "upstream_error"],
  ];
  for (const [nextMode, status, code] of cases) {
    mode = nextMode;
    const res = await call({
      action: "check-key",
      provider: "opencode",
      key: "sk-probe-secret",
    });
    assert.equal(res.status, status, nextMode);
    assert.equal(res.json.code, code, nextMode);
    assert.equal(res.text.includes("sk-probe-secret"), false, nextMode);
  }
});

void test("think save validates active selection and hub invariants without touching hilbert.env", async (t) => {
  const { envPath } = fixture(
    t,
    [
      "MODEL_PROVIDER=custom",
      "CUSTOM_MODEL=vendor/model",
      "CUSTOM_BASE_URL=https://api.example.com/v1",
      "CUSTOM_API_KEY=custom-secret",
      "HELPER_MODEL=helper-model",
    ].join("\n") + "\n",
  );
  process.env.HILBERT_HUB_MODE = "1";
  const validEnv = readFileSync(envPath, "utf8");
  for (const body of [
    {
      action: "save",
      flow: "think",
      provider: "opencode",
      model: "deepseek-v4.1-flash",
      effort: "high",
    },
    {
      action: "save",
      flow: "think",
      provider: "custom",
      model: "other/model",
      effort: "high",
    },
  ]) {
    const res = await call(body);
    assert.equal(res.status, 409, res.text);
    assert.equal(res.json.code, "stale_selection");
    assert.equal(readFileSync(envPath, "utf8"), validEnv);
  }
  const cases: Array<{ env: string; model: string; code: string }> = [
    {
      env: validEnv.replace("CUSTOM_MODEL=vendor/model", "CUSTOM_MODEL=deepseek-v4-pro"),
      model: "deepseek-v4-pro",
      code: "banned_model",
    },
    {
      env: validEnv.replace("HELPER_MODEL=helper-model", "HELPER_MODEL=deepseek-v4-pro"),
      model: "vendor/model",
      code: "banned_model",
    },
    {
      env: validEnv.replace("CUSTOM_MODEL=vendor/model", "CUSTOM_MODEL=vendor/model?bad"),
      model: "vendor/model?bad",
      code: "invalid_model",
    },
    {
      env: validEnv.replace("CUSTOM_API_KEY=custom-secret", "CUSTOM_API_KEY=bad key"),
      model: "vendor/model",
      code: "invalid_key",
    },
    {
      env: validEnv.replace("CUSTOM_API_KEY=custom-secret\n", ""),
      model: "vendor/model",
      code: "missing_key",
    },
    {
      env: validEnv.replace(
        "CUSTOM_BASE_URL=https://api.example.com/v1",
        "CUSTOM_BASE_URL=https://api.example.com/v1?x=1",
      ),
      model: "vendor/model",
      code: "invalid_base",
    },
  ];
  for (const item of cases) {
    writeFileSync(envPath, item.env, { mode: 0o600 });
    const webfetch = t.mock.method(globalThis, "fetch", async () =>
      assert.fail("invalid think save must not reach the network"),
    );
    const res = await call({
      action: "save",
      flow: "think",
      provider: "custom",
      model: item.model,
      effort: "high",
    });
    assert.equal(res.status, 400, item.code);
    assert.equal(res.json.code, item.code, res.text);
    assert.equal(readFileSync(envPath, "utf8"), item.env, item.code);
    webfetch.mock.restore();
  }
});

function hubFixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "model-config-hub-check-"));
  const config = join(home, ".config/hilbert-prod");
  const tokens = join(home, ".config/hilbert-v4");
  for (const dir of [config, tokens]) mkdirSync(dir, { recursive: true });
  for (const name of ["hq-relay-ro", "hq-relay", "sb-mcp", "tg-delivery"])
    writeFileSync(join(tokens, name + ".token"), name, { mode: 0o600 });
  const envPath = join(config, "hilbert.env");
  writeFileSync(
    envPath,
    [
      "HILBERT_PRIMARY_BOT_ID=1",
      "OWNER_USER_ID=1",
      "TELEGRAM_ALLOWED_USER_IDS=1",
      "ASSISTANT_BEARER=test",
      "TELEGRAM_WEBHOOK_SECRET_TOKEN=test",
      "MODEL_PROVIDER=opencode",
      "OPENCODE_MODEL=deepseek-v4.1-flash",
      "OPENCODE_API_KEY=sk-test",
      `SECOND_BRAIN_MCP_TOKEN_FILE=${join(tokens, "sb-mcp.token")}`,
      "SECOND_BRAIN_MCP_URL=http://127.0.0.1:18743/mcp",
      "HQ_RELAY_URL=http://127.0.0.1:18742",
    ].join("\n") + "\n",
    { mode: 0o600 },
  );
  const previous = {
    IVA_ENV_FILE: process.env.IVA_ENV_FILE,
    HILBERT_HUB_MODE: process.env.HILBERT_HUB_MODE,
  };
  process.env.IVA_ENV_FILE = envPath;
  process.env.HILBERT_HUB_MODE = "1";
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  const checkEnv = join(
    import.meta.dirname,
    "..",
    "..",
    "ops",
    "hilbert",
    "check-prod-env.sh",
  );
  const runCheck = () =>
    spawnSync(checkEnv, ["--hub-mode"], {
      env: { HOME: home, PATH: process.env.PATH },
      encoding: "utf8",
    });
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("opencode.ai"))
      return jsonResponse({
        data: [{ id: "deepseek-v4.1-flash" }, { id: "kimi-k3" }],
      });
    if (url.includes("openrouter.ai"))
      return jsonResponse({
        choices: [{ message: { content: "pong", tool_calls: [] } }],
      });
    if (url.includes("api.example.com"))
      return jsonResponse({ data: [{ id: "vendor/model" }] });
    return jsonResponse({}, 500);
  });

  return { envPath, runCheck };
}

const think = {
  action: "save",
  flow: "think",
  provider: "opencode",
  model: "deepseek-v4.1-flash",
  effort: "high",
};
const switchToRouter = {
  action: "save",
  flow: "model",
  provider: "openrouter",
  model: "openai/gpt-5.1",
  key: "or-key",
};
const invalidBase = "CUSTOM_BASE_URL=http://127.0.0.1:8080\n";
for (const { name, drift, body, code } of [
  {
    name: "think cannot default a missing provider to opencode",
    drift: (env: string) => env.replace("MODEL_PROVIDER=opencode\n", ""),
    body: think, code: "disallowed_provider",
  },
  {
    name: "think cannot substitute the catalog default for a prefix-only active model",
    drift: (env: string) => env.replace("deepseek-v4.1-flash", "opencode-go/"),
    body: think, code: "invalid_model",
  },
  {
    name: "switching to OpenRouter cannot retain a banned OPENCODE_MODEL",
    drift: (env: string) => env.replace("deepseek-v4.1-flash", "deepseek-v4-pro"),
    body: switchToRouter, code: "banned_model",
  },
  {
    name: "think cannot retain an insecure inactive custom base",
    drift: (env: string) => env + invalidBase,
    body: think, code: "invalid_base",
  },
  {
    name: "model switch cannot retain an insecure inactive custom base",
    drift: (env: string) => env + invalidBase,
    body: switchToRouter, code: "invalid_base",
  },
  {
    name: "model switch cannot retain an invalid thinking effort",
    drift: (env: string) => env + "THINKING_EFFORT=turbo\n",
    body: switchToRouter, code: "invalid_effort",
  },
]) {
  void test(`hub save parity: ${name}`, async (t) => {
    const { envPath, runCheck } = hubFixture(t);
    assert.equal(runCheck().status, 0);
    const before = drift(readFileSync(envPath, "utf8"));
    writeFileSync(envPath, before);
    assert.equal(runCheck().status, 1);
    const res = await call(body);
    assert.equal(res.status, 400, res.text);
    assert.equal(res.json.code, code);
    assert.equal(res.json.ok, false);
    assert.equal(readFileSync(envPath, "utf8"), before);
  });
}

void test("hub save cannot build a missing file from process.env", async (t) => {
  const { dir } = fixture(t, "");
  const missing = join(dir, "missing.env");
  process.env.IVA_ENV_FILE = missing;
  process.env.HILBERT_HUB_MODE = "1";
  const network = t.mock.method(globalThis, "fetch", async () => jsonResponse({}));
  const res = await call(switchToRouter);
  assert.equal(res.status, 400);
  assert.equal(res.json.code, "invalid_request");
  assert.equal(network.mock.callCount(), 0);
  assert.throws(() => statSync(missing), { code: "ENOENT" });
});

void test("hub save parity: provider switch can remove a banned helper and clear invalid effort", async (t) => {
  const { envPath, runCheck } = hubFixture(t);
  const initial = readFileSync(envPath, "utf8");
  writeFileSync(envPath, initial + "HELPER_MODEL=deepseek-v4-pro\nTHINKING_EFFORT=turbo\n");
  assert.equal(runCheck().status, 1);
  const res = await call({ ...switchToRouter, effort: null });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.doesNotMatch(readFileSync(envPath, "utf8"), /^(HELPER_MODEL|THINKING_EFFORT)=/mu);
  assert.equal(runCheck().status, 0);
});

void test("hub save parity: accepted saves pass check-prod-env.sh --hub-mode and rejected saves leave file byte-for-byte", async (t) => {
  const { envPath, runCheck } = hubFixture(t);
  const initial = readFileSync(envPath, "utf8").replace("deepseek-v4.1-flash", "opencode-go/deepseek-v4.1-flash");
  writeFileSync(envPath, initial + "THINKING_EFFORT=turbo\n");
  assert.equal(runCheck().status, 1);
  const accepted = [
    think,
    {
      action: "save",
      flow: "model",
      provider: "opencode",
      model: "deepseek-v4.1-flash",
      helperSame: true,
      effort: "high",
    },
    { ...switchToRouter, effort: "low" },
    {
      action: "save",
      flow: "model",
      provider: "custom",
      model: "vendor/model",
      key: "custom-key",
      base: "https://api.example.com/v1",
      effort: null,
    },
    {
      action: "save",
      flow: "think",
      provider: "custom",
      model: "vendor/model",
      effort: "high",
    },
  ];
  for (const body of accepted) {
    const res = await call(body);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.ok, true);
    const check = runCheck();
    assert.equal(check.status, 0, `${JSON.stringify(body)}: ${check.stdout}${check.stderr}`);
  }

  const beforeRejected = readFileSync(envPath, "utf8");
  const rejected = [
    {
      action: "save",
      flow: "model",
      provider: "custom",
      model: "vendor/model?bad",
      key: "custom-key",
      base: "https://api.example.com/v1",
      effort: null,
    },
    {
      action: "save",
      flow: "model",
      provider: "custom",
      model: "vendor/model",
      key: "custom-key",
      base: "https://api.example.com/v1",
      helperModel: "a".repeat(129),
      effort: null,
    },
    {
      action: "save",
      flow: "model",
      provider: "custom",
      model: "vendor/model",
      key: "custom-key",
      base: "https://api.example.com/v1?x=1",
      effort: null,
    },
    {
      action: "save",
      flow: "model",
      provider: "custom",
      model: "vendor/model",
      key: "custom-key",
      base: "https://127.1/v1",
      effort: null,
    },
    {
      action: "save",
      flow: "model",
      provider: "custom",
      model: "vendor/model",
      dropKey: true,
      base: "https://api.example.com/v1",
      effort: null,
    },
  ];
  for (const body of rejected) {
    const res = await call(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(readFileSync(envPath, "utf8"), beforeRejected, JSON.stringify(body));
  }
});
