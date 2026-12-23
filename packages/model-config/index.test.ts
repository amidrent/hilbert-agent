/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  BANNED_MODELS,
  buildModelConfigView,
  checkHttpProviderKey,
  fetchHttpModelOptions,
  formatEnvLine,
  HUB_ALLOWED_PROVIDERS,
  isBannedModel,
  isHubAllowedProvider,
  isValidEnvLiteralValue,
  isValidHttpsBaseUrl,
  isValidHubModelId,
  ModelConfigError,
  modelSummaryFor,
  parseEnvText,
  readEnvValues,
  SAFE_MODEL_SUMMARY_LINE,
  upsertEnv,
  validateHttpModelSelection,
} from "./index.ts";

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "model-config-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const okJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

void test("env-file primitives read, format and atomically upsert with 0600", async (t) => {
  const dir = tempDir(t);
  const path = join(dir, "hilbert.env");
  assert.deepEqual(parseEnvText("A=1\n# c\nB=\"two\"\n"), { A: "1", B: "two" });
  assert.equal(formatEnvLine("A", "one"), "A=one");
  assert.throws(() => formatEnvLine("A", "bad value "), /edge-space|space/u);
  await upsertEnv(path, { MODEL_PROVIDER: "opencode", OPENCODE_MODEL: "deepseek-v4.1-flash" });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(await readEnvValues(path), {
    MODEL_PROVIDER: "opencode",
    OPENCODE_MODEL: "deepseek-v4.1-flash",
  });
  await upsertEnv(path, { OPENCODE_MODEL: null, HELPER_MODEL: "helper-x" });
  assert.equal(readFileSync(path, "utf8"), "MODEL_PROVIDER=opencode\nHELPER_MODEL=helper-x\n");
  writeFileSync(path, "MODEL_PROVIDER=openrouter\n");
  assert.deepEqual(await readEnvValues(path), { MODEL_PROVIDER: "openrouter" });
});

void test("hub allowlist and D-150 banned models are exact and case-insensitive", () => {
  assert.deepEqual([...HUB_ALLOWED_PROVIDERS], ["opencode", "openrouter", "custom"]);
  assert.equal(isHubAllowedProvider("opencode"), true);
  assert.equal(isHubAllowedProvider("custom"), true);
  for (const rejected of ["ollama", "antigravity", "claude", "codex", "", "__proto__"])
    assert.equal(isHubAllowedProvider(rejected), false, rejected);
  assert.deepEqual([...BANNED_MODELS], ["deepseek-v4-pro", "opencode-go/deepseek-v4-pro"]);
  for (const banned of ["deepseek-v4-pro", "opencode-go/deepseek-v4-pro", " DeepSeek-V4-Pro ", "OPENCODE-GO/DEEPSEEK-V4-PRO"])
    assert.equal(isBannedModel(banned), true, banned);
  assert.equal(isBannedModel("deepseek-v4.1-flash"), false);
  assert.equal(isBannedModel(undefined), false);
});

void test("HTTPS base validation mirrors the hub-mode production policy", () => {
  for (const valid of [
    "https://api.example.com/v1",
    "https://api.example.com",
    "https://api.example.com:8443/v1",
    "https://api.example.com/v1///",
    "https://127.0.0.1:8443/v1",
    "https://api.example.com/v1_comma,colon:plus+equals=at",
  ])
    assert.equal(isValidHttpsBaseUrl(valid), true, valid);
  for (const invalid of [
    "",
    "http://api.example.com/v1",
    "ftp://api.example.com/v1",
    "https://user:pass@api.example.com/v1",
    "https://user@api.example.com/v1",
    "https://api.example.com/v1?x=1",
    "https://api.example.com/v1#frag",
    "https://api.example.com/%31/v1",
    "https://api.example.com/v1 with space",
    "https://api.example.com/v1\n",
    "https://api.example.com:0/v1",
    "https://api.example.com:99999/v1",
    "https://-bad.example.com/v1",
    "https://999.1.1.1/v1",
    "https://127.1/v1",
    "https://0x7f000001/v1",
    "https://2130706433/v1",
    "https://0177.0.0.1/v1",
    " https://api.example.com/v1",
    "https://api.example.com/v1 ",
    "not-a-url",
  ])
    assert.equal(isValidHttpsBaseUrl(invalid), false, invalid);
});

void test("env literal and hub model id validators match check-prod-env.sh", () => {
  for (const valid of ["sk-key_1", "a.b,c:d@e+f/g-h", "token=value"])
    assert.equal(isValidEnvLiteralValue(valid), true, valid);
  for (const invalid of ["", "has space", "bad\nline", "quote'", "hash#", "percent%", "star*", "юникод"])
    assert.equal(isValidEnvLiteralValue(invalid), false, invalid);
  for (const valid of ["deepseek-v4.1-flash", "opencode-go/kimi-k3", "vendor/model:tag_1", "a".repeat(128)])
    assert.equal(isValidHubModelId(valid), true, valid);
  for (const invalid of [
    "",
    "a".repeat(129),
    "bad model",
    "bad?model",
    "bad%model",
    "deepseek-v4-pro",
    " DeepSeek-V4-Pro ",
    "opencode-go/deepseek-v4-pro",
    "OPENCODE-GO/DEEPSEEK-V4-PRO",
  ])
    assert.equal(isValidHubModelId(invalid), false, invalid);
});

void test("buildModelConfigView defaults to opencode and exposes no secret values", () => {
  const view = buildModelConfigView({
    OPENCODE_API_KEY: "sk-super-secret",
    OPENROUTER_API_KEY: "or-secret",
    CUSTOM_API_KEY: "custom-secret",
    TAVILY_API_KEY: "tavily-secret",
    MODEL_PROVIDER: "opencode",
    THINKING_EFFORT: "high",
  });
  assert.equal(view.provider, "opencode");
  assert.equal(view.providerIsValid, true);
  assert.equal(view.providerLabel, "opencode");
  assert.equal(view.model, "deepseek-v4.1-flash");
  assert.equal(view.effort, "high");
  assert.equal(view.adjustableThinking, true);
  assert.equal(view.helperModel, null);
  assert.equal(view.line, SAFE_MODEL_SUMMARY_LINE);
  assert.equal(view.searchProvider, "tavily");
  assert.equal(view.searchHasKey, true);
  const opencode = view.availableProviders.find((p) => p.id === "opencode");
  assert.equal(opencode?.hasKey, true);
  const serialized = JSON.stringify(view);
  for (const secret of ["sk-super-secret", "or-secret", "custom-secret", "tavily-secret"])
    assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes("apiKey"), false);
  const hub = buildModelConfigView({ MODEL_PROVIDER: "opencode" }, { hubMode: true });
  assert.deepEqual(hub.availableProviders.map((p) => p.id), ["opencode", "openrouter", "custom"]);
  assert.equal(hub.hubMode, true);
});

void test("buildModelConfigView handles invalid providers and helper/effort rules", () => {
  const invalid = buildModelConfigView({ MODEL_PROVIDER: "ollmaa", OLLAMA_MODEL: "wrong" });
  assert.equal(invalid.provider, "opencode");
  assert.equal(invalid.providerIsValid, false);
  assert.equal(invalid.providerLabel, "invalid (ollmaa)");
  assert.equal(invalid.model, "?");
  const helper = buildModelConfigView({ MODEL_PROVIDER: "opencode", HELPER_MODEL: " kimi-k3 " });
  assert.equal(helper.helperModel, "kimi-k3");
  const blankHelper = buildModelConfigView({ MODEL_PROVIDER: "opencode", HELPER_MODEL: "" });
  assert.equal(blankHelper.helperModel, null);
  const badEffort = buildModelConfigView({ MODEL_PROVIDER: "opencode", THINKING_EFFORT: "extreme" });
  assert.equal(badEffort.effort, null);
  const responses = buildModelConfigView({
    MODEL_PROVIDER: "opencode",
    OPENCODE_PROTOCOL: "responses",
    THINKING_EFFORT: "high",
  });
  assert.equal(responses.adjustableThinking, false);
  assert.equal(responses.effort, null);
  const custom = buildModelConfigView({
    MODEL_PROVIDER: "custom",
    CUSTOM_MODEL: "vendor/model",
    CUSTOM_BASE_URL: "https://api.example.com/v1",
  });
  assert.equal(custom.line, "Custom · vendor/model");
  assert.equal(custom.providerDisplayName, "Custom API");
  assert.match(modelSummaryFor({ MODEL_PROVIDER: "codex", CODEX_MODEL: "gpt-5.5" }).line, /OpenAI · gpt-5\.5/u);
});

void test("fetchHttpModelOptions loads live HTTP catalogs, strips banned models, and never leaks keys", async () => {
  let requested = "";
  let auth = "";
  const models = await fetchHttpModelOptions("opencode", {
    key: "sk-secret",
    fetchFn: async (input, init) => {
      requested = String(input);
      auth = new Headers(init?.headers).get("authorization") ?? "";
      return okJson({
        data: [
          { id: "deepseek-v4-pro" },
          { id: "deepseek-v4.1-flash" },
          { id: "glm-5.2" },
          { id: "opencode-go/deepseek-v4-pro" },
        ],
      });
    },
  });
  assert.match(requested, /opencode\.ai\/zen\/go\/v1\/models$/u);
  assert.equal(auth, "Bearer sk-secret");
  assert.deepEqual(models.map((m) => m.id), ["deepseek-v4.1-flash", "glm-5.2"]);
  assert.deepEqual(models[0]?.reasoningLevels, ["low", "medium", "high"]);
  // OpenRouter serves its curated static list without network access.
  const openrouter = await fetchHttpModelOptions("openrouter", {
    fetchFn: async () => assert.fail("openrouter static list must not fetch"),
  });
  assert.ok(openrouter.length > 0);
  assert.equal(openrouter.some((m) => isBannedModel(m.id)), false);
  // custom requires a base.
  await assert.rejects(
    () => fetchHttpModelOptions("custom", {}),
    (e: unknown) => e instanceof ModelConfigError && e.code === "base_missing",
  );
  await assert.rejects(
    () =>
      fetchHttpModelOptions("opencode", {
        fetchFn: async () => okJson({ error: "no" }, 401),
      }),
    (e: unknown) =>
      e instanceof ModelConfigError &&
      e.code === "auth_rejected" &&
      !e.message.includes("sk-secret"),
  );
  await assert.rejects(
    () =>
      fetchHttpModelOptions("opencode", {
        fetchFn: async () => {
          throw new TypeError("fetch failed");
        },
      }),
    (e: unknown) => e instanceof ModelConfigError && e.code === "catalog_unavailable",
  );
  await assert.rejects(
    () =>
      fetchHttpModelOptions("opencode", {
        fetchFn: async () => okJson({ data: [{ nope: true }] }),
      }),
    (e: unknown) => e instanceof ModelConfigError && e.code === "catalog_invalid",
  );
});

void test("checkHttpProviderKey only confirms 2xx, rejects 401/403 with 400 and other failures as upstream 502", async () => {
  const urls: string[] = [];
  const ok = await checkHttpProviderKey("openrouter", "sk-key", {
    fetchFn: async (input, init) => {
      urls.push(String(input));
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer sk-key");
      return okJson({ data: { label: "ok" } });
    },
  });
  assert.deepEqual(ok, { ok: true });
  assert.deepEqual(urls, ["https://openrouter.ai/api/v1/key"]);
  for (const status of [401, 403])
    await assert.rejects(
      () =>
        checkHttpProviderKey("opencode", "sk-secret", {
          fetchFn: async () => okJson({}, status),
        }),
      (e: unknown) =>
        e instanceof ModelConfigError &&
        e.code === "auth_rejected" &&
        e.status === 400 &&
        !e.message.includes("sk-secret"),
      String(status),
    );
  for (const status of [404, 429, 500, 502]) {
    await assert.rejects(
      () =>
        checkHttpProviderKey("opencode", "sk-secret", {
          fetchFn: async () => okJson({}, status),
        }),
      (e: unknown) =>
        e instanceof ModelConfigError &&
        e.code === "upstream_error" &&
        e.status === 502 &&
        !e.message.includes("sk-secret"),
      String(status),
    );
  }
  for (const error of [
    new TypeError("fetch failed"),
    Object.assign(new Error("timed out"), { name: "TimeoutError" }),
  ])
    await assert.rejects(
      () =>
        checkHttpProviderKey("opencode", "sk-secret", {
          fetchFn: async () => {
            throw error;
          },
        }),
      (e: unknown) =>
        e instanceof ModelConfigError &&
        e.code === "upstream_error" &&
        e.status === 502 &&
        !e.message.includes("sk-secret"),
    );
});

void test("validateHttpModelSelection rejects banned models and validates HTTP providers", async () => {
  for (const banned of ["deepseek-v4-pro", "opencode-go/deepseek-v4-pro"]) {
    await assert.rejects(
      () => validateHttpModelSelection({ provider: "opencode", model: banned }),
      (e: unknown) => e instanceof ModelConfigError && e.code === "banned_model",
    );
  }
  const opencode = await validateHttpModelSelection(
    { provider: "opencode", model: "deepseek-v4.1-flash", key: "k" },
    {
      fetchFn: async () =>
        okJson({ data: [{ id: "deepseek-v4.1-flash" }, { id: "deepseek-v4-pro" }] }),
    },
  );
  assert.equal(opencode.id, "deepseek-v4.1-flash");
  await assert.rejects(
    () =>
      validateHttpModelSelection(
        { provider: "opencode", model: "missing-model", key: "k" },
        {
          fetchFn: async () => okJson({ data: [{ id: "deepseek-v4.1-flash" }] }),
        },
      ),
    (e: unknown) => e instanceof ModelConfigError && e.code === "model_unavailable",
  );
  // custom accepts a typed model when GET /models is unavailable.
  const custom = await validateHttpModelSelection(
    { provider: "custom", model: "vendor/model", base: "https://api.example.com/v1" },
    {
      fetchFn: async () => okJson({}, 404),
    },
  );
  assert.equal(custom.id, "vendor/model");
  await assert.rejects(
    () =>
      validateHttpModelSelection(
        { provider: "custom", model: "vendor/model", base: "https://api.example.com/v1", key: "bad" },
        { fetchFn: async () => okJson({}, 401) },
      ),
    (e: unknown) => e instanceof ModelConfigError && e.code === "auth_rejected",
  );
  const openrouter = await validateHttpModelSelection(
    { provider: "openrouter", model: "openai/gpt-5.1", key: "k" },
    {
      fetchFn: async (input) => {
        assert.match(String(input), /openrouter\.ai\/api\/v1\/chat\/completions$/u);
        return okJson({ choices: [{ message: { content: "pong", tool_calls: [] } }] });
      },
    },
  );
  assert.equal(openrouter.id, "openai/gpt-5.1");
  assert.equal(openrouter.answered, true);
  await assert.rejects(
    () =>
      validateHttpModelSelection(
        { provider: "openrouter", model: "missing/model", key: "sk-echo-secret" },
        {
          fetchFn: async () =>
            okJson({ error: { message: "bad key sk-echo-secret" } }, 400),
        },
      ),
    (e: unknown) =>
      e instanceof ModelConfigError &&
      e.code === "model_unavailable" &&
      !e.message.includes("sk-echo-secret"),
  );
});
