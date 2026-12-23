/* eslint-disable @typescript-eslint/no-floating-promises, @typescript-eslint/require-await -- Node owns registration; test doubles return promises. */
import assert from "node:assert/strict";
import test from "node:test";
import {
  checkCoreProviderKey,
  createModelConfigClient,
  getCoreModelConfig,
  isHubMode,
  listCoreModels,
  ModelConfigClientError,
  modelConfigUrl,
  requestModelConfig,
  saveCoreModelConfig,
} from "./model-config-client.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

void test("loopback client posts to the route with secret header and parses ok config", async () => {
  let seenUrl = "";
  let seenSecret = "";
  let seenBody: Record<string, unknown> = {};
  let seenSignal: AbortSignal | undefined;
  const config = await requestModelConfig<{ ok: true; config: Record<string, unknown> }>(
    { action: "get" },
    {
      baseUrl: "http://127.0.0.1:9999/",
      secret: "s3cret",
      fetchFn: async (input, init) => {
        seenUrl = String(input);
        seenSecret = new Headers(init?.headers).get("x-telegram-bot-api-secret-token") ?? "";
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        seenSignal = init?.signal instanceof AbortSignal ? init.signal : undefined;
        return json({ ok: true, config: { provider: "opencode" } });
      },
    },
  );
  assert.equal(seenUrl, "http://127.0.0.1:9999/eve/v1/telegram/model-config");
  assert.equal(seenSecret, "s3cret");
  assert.deepEqual(seenBody, { action: "get" });
  assert.ok(seenSignal instanceof AbortSignal);
  assert.deepEqual(config.config, { provider: "opencode" });
  assert.equal(modelConfigUrl("http://example.test/"), "http://example.test/eve/v1/telegram/model-config");
});

void test("transient fetch failed retries twice with 250ms/600ms backoff then succeeds", async () => {
  let attempts = 0;
  const sleeps: number[] = [];
  const result = await requestModelConfig(
    { action: "get" },
    {
      baseUrl: "http://127.0.0.1:1",
      secret: "s",
      fetchFn: async () => {
        attempts += 1;
        if (attempts < 3) throw new TypeError("fetch failed");
        return json({ ok: true, config: { provider: "opencode" } });
      },
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    },
  );
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [250, 600]);
  assert.equal((result.config as Record<string, unknown>).provider, "opencode");
});

void test("all transient failures propagate after exactly two retries", async () => {
  let attempts = 0;
  const sleeps: number[] = [];
  await assert.rejects(
    () =>
      requestModelConfig(
        { action: "get" },
        {
          baseUrl: "http://127.0.0.1:1",
          secret: "s",
          fetchFn: async () => {
            attempts += 1;
            const error = new Error("socket hang up");
            (error as Error & { code?: string }).code = "ECONNRESET";
            throw error;
          },
          sleepFn: async (ms) => {
            sleeps.push(ms);
          },
        },
      ),
    /socket hang up/u,
  );
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [250, 600]);
});

void test("non-transient and AbortError failures are never retried", async () => {
  for (const [name, error] of [
    ["semantic", new Error("bad request")],
    ["abort", Object.assign(new Error("aborted"), { name: "AbortError" })],
  ] as const) {
    let attempts = 0;
    const sleeps: number[] = [];
    await assert.rejects(
      () =>
        requestModelConfig(
          { action: "get" },
          {
            baseUrl: "http://127.0.0.1:1",
            secret: "s",
            fetchFn: async () => {
              attempts += 1;
              throw error;
            },
            sleepFn: async (ms) => {
              sleeps.push(ms);
            },
          },
        ),
      /./u,
      name,
    );
    assert.equal(attempts, 1, name);
    assert.deepEqual(sleeps, [], name);
  }
});

void test("route error payloads become typed ModelConfigClientError without leaking request secrets", async () => {
  await assert.rejects(
    () =>
      requestModelConfig(
        { action: "check-key", provider: "opencode", key: "super-secret" },
        {
          baseUrl: "http://127.0.0.1:1",
          secret: "s",
          fetchFn: async () =>
            json(
              { ok: false, code: "auth_rejected", message: "provider rejected credentials (401)", status: 502 },
              502,
            ),
        },
      ),
    (error: unknown) =>
      error instanceof ModelConfigClientError &&
      error.code === "auth_rejected" &&
      error.status === 502 &&
      !error.message.includes("super-secret"),
  );
  await assert.rejects(
    () =>
      requestModelConfig(
        { action: "get" },
        {
          baseUrl: "http://127.0.0.1:1",
          secret: "s",
          fetchFn: async () => new Response("not-json", { status: 200 }),
        },
      ),
    (error: unknown) =>
      error instanceof ModelConfigClientError &&
      error.code === "invalid_response" &&
      error.status === 200,
  );
});

void test("convenience helpers map get/list/check/save to route actions", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    assert.equal(url, "http://127.0.0.1:7/eve/v1/telegram/model-config");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push(body);
    if (body.action === "get" || body.action === "save")
      return json({ ok: true, config: { provider: "opencode" } });
    if (body.action === "list-models")
      return json({ ok: true, models: [{ id: "deepseek-v4.1-flash", reasoningLevels: ["low"] }] });
    return json({ ok: true });
  };
  const options = { baseUrl: "http://127.0.0.1:7", secret: "s", fetchFn };
  assert.equal((await getCoreModelConfig(options)).provider, "opencode");
  const models = await listCoreModels("custom", { ...options, key: "k", base: "https://x" });
  assert.deepEqual(models.map((m) => m.id), ["deepseek-v4.1-flash"]);
  await checkCoreProviderKey("custom", "k", { ...options, base: "https://x" });
  assert.equal((await saveCoreModelConfig({ flow: "think", provider: "opencode", model: "m", effort: "high" }, options)).provider, "opencode");
  const client = createModelConfigClient(options);
  await client.get();
  await client.listModels("opencode");
  await client.checkKey("opencode", "k");
  await client.save({ flow: "think" });
  assert.deepEqual(calls.map((c) => c.action), [
    "get",
    "list-models",
    "check-key",
    "save",
    "get",
    "list-models",
    "check-key",
    "save",
  ]);
});

void test("isHubMode reads HILBERT_HUB_MODE strictly", () => {
  assert.equal(isHubMode({ HILBERT_HUB_MODE: "1" }), true);
  assert.equal(isHubMode({ HILBERT_HUB_MODE: "0" }), false);
  assert.equal(isHubMode({}), false);
});
