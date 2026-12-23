/* eslint-disable @typescript-eslint/no-floating-promises, @typescript-eslint/require-await -- Node owns registration; test doubles return promises. */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";

const root = mkdtempSync(join(tmpdir(), "iva-wizard-hub-"));
const dataDir = join(root, "data");
const pollEnvPath = join(root, "poll.env");
const stalePollEnv =
  "MODEL_PROVIDER=ollama\nOLLAMA_MODEL=deepseek-v4-pro\nOPENCODE_API_KEY=stale-poll-key\n";
mkdirSync(dataDir, { recursive: true });
writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ menuStyle: "rich" }));
writeFileSync(pollEnvPath, stalePollEnv, { mode: 0o600 });
process.env.ASSISTANT_DATA_DIR = dataDir;
process.env.IVA_ENV_FILE = pollEnvPath;
process.env.HILBERT_HUB_MODE = "1";
process.env.TELEGRAM_BOT_TOKEN = "token";
process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN = "hub-secret";
process.env.TELEGRAM_ALLOWED_USER_IDS = "42";
process.env.OWNER_USER_ID = "42";
process.env.AGENT_LANGUAGE = "en";
process.env.ASSISTANT_HOST = "http://127.0.0.1:8723";
delete process.env.ASSISTANT_TIMEZONE;
process.env.IVA_PORT = "8723";

after(() => rmSync(root, { recursive: true, force: true }));

const wizards = await import(`./wizards.ts?hub=${Date.now()}`);

type ProviderView = {
  id: string;
  label: string;
  auth: string;
  hasKey: boolean;
  base?: string;
  baseVar?: string | null;
  keyVar?: string | null;
  modelVar?: string;
};
type CoreState = {
  provider: string;
  model: string;
  helperModel: string | null;
  effort: string | null;
  availableProviders: ProviderView[];
};
let coreState: CoreState;
let routeCalls: Array<Record<string, unknown>> = [];
let routeHeaders: string[] = [];
let telegramCalls: Array<{ method: string; text: string }> = [];
let checkKeyReject: string | null = null;
let modelCatalog: Record<string, string[]>;

function configView() {
  const meta = coreState.availableProviders.find((p) => p.id === coreState.provider);
  const label = coreState.provider === "opencode"
    ? "OpenCode"
    : coreState.provider === "openrouter"
      ? "OpenRouter"
      : "Custom";
  return {
    hubMode: true,
    provider: coreState.provider,
    providerIsValid: true,
    providerLabel: coreState.provider,
    providerDisplayName: meta?.label ?? coreState.provider,
    model: coreState.model,
    helperModel: coreState.helperModel,
    effort: coreState.effort,
    contextWindow: 131072,
    adjustableThinking: true,
    line: `${label} · ${coreState.model}`,
    availableProviders: coreState.availableProviders,
    searchProvider: "tavily",
    searchHasKey: false,
  };
}

function resetCore() {
  coreState = {
    provider: "opencode",
    model: "deepseek-v4.1-flash",
    helperModel: "kimi-k3",
    effort: "high",
    availableProviders: [
      { id: "opencode", label: "OpenCode Go", auth: "key", hasKey: true, base: "https://opencode.ai/zen/go/v1", baseVar: null, keyVar: "OPENCODE_API_KEY", modelVar: "OPENCODE_MODEL" },
      { id: "openrouter", label: "OpenRouter", auth: "key", hasKey: false, base: "https://openrouter.ai/api/v1", baseVar: null, keyVar: "OPENROUTER_API_KEY", modelVar: "OPENROUTER_MODEL" },
      { id: "custom", label: "Custom API", auth: "key-optional", hasKey: true, base: "https://api.example.com/v1", baseVar: "CUSTOM_BASE_URL", keyVar: "CUSTOM_API_KEY", modelVar: "CUSTOM_MODEL" },
    ],
  };
  routeCalls = [];
  routeHeaders = [];
  telegramCalls = [];
  checkKeyReject = null;
  modelCatalog = {
    opencode: ["deepseek-v4.1-flash", "kimi-k3"],
    openrouter: ["openai/gpt-5.1"],
    custom: ["vendor/model"],
  };
}

beforeEach(resetCore);

const telegramOk = () =>
  Response.json({ ok: true, result: { message_id: 77 } });

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(typeof input === "object" && "url" in input ? input.url : input);
  if (url.includes("api.telegram.org")) {
    const method = url.split("/").at(-1) ?? "";
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      text?: string;
      rich_message?: { markdown?: string };
    };
    telegramCalls.push({
      method,
      text: body.rich_message?.markdown ?? body.text ?? "",
    });
    return telegramOk();
  }
  if (url.endsWith("/eve/v1/telegram/model-config")) {
    routeHeaders.push(
      new Headers(init?.headers).get("x-telegram-bot-api-secret-token") ?? "",
    );
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    routeCalls.push(body);
    const action = body.action;
    if (action === "get") return Response.json({ ok: true, config: configView() });
    if (action === "list-models") {
      const provider = String(body.provider);
      if (provider === "custom" && !body.base && !coreState.availableProviders.find((p) => p.id === "custom")?.base)
        return Response.json({ ok: false, code: "base_missing", message: "CUSTOM_BASE_URL is not set", status: 400 }, { status: 400 });
      const ids = modelCatalog[provider] ?? [];
      return Response.json({
        ok: true,
        models: ids.map((id) => ({ id, reasoningLevels: provider === "opencode" ? ["low", "medium", "high"] : [] })),
      });
    }
    if (action === "check-key") {
      if (body.key === "bad-key" || checkKeyReject === body.key)
        return Response.json(
          { ok: false, code: "auth_rejected", message: "provider rejected credentials (403)", status: 502 },
          { status: 502 },
        );
      return Response.json({ ok: true });
    }
    if (action === "save") {
      const flow = body.flow;
      if (flow === "think") {
        coreState.effort = typeof body.effort === "string" ? body.effort : null;
      } else {
        coreState.provider = String(body.provider);
        coreState.model = String(body.model);
        if (typeof body.effort === "string" || body.effort === null)
          coreState.effort = typeof body.effort === "string" ? body.effort : null;
        if (body.helperSame === true || body.helperModel === null || body.helperModel === "")
          coreState.helperModel = null;
        else if (typeof body.helperModel === "string")
          coreState.helperModel = body.helperModel;
      }
      return Response.json({ ok: true, config: configView() });
    }
    return Response.json({ ok: false, code: "invalid_action", message: "bad action", status: 400 }, { status: 400 });
  }
  throw new TypeError("fetch failed");
}) as typeof fetch;

const CHAT = 7;
const USER = "42";
let seq = 0;

function seed(step: string, extra: Record<string, unknown> = {}) {
  seq += 1;
  const chat = CHAT + seq;
  const st = wizards.flows.start(chat, USER, "model") as unknown as Record<string, unknown>;
  st.step = step;
  st.msgId = 11;
  Object.assign(st, extra);
  return { chat, user: USER, st };
}

function tap(chat: number, data: string, messageId = 11) {
  return wizards.handleWizardCallback({
    id: `cb-${seq}`,
    data,
    from: { id: 42 },
    message: { chat: { id: chat }, message_id: messageId },
  });
}

function lastEdit(): string {
  const edits = telegramCalls.filter((c) => c.method === "editMessageText");
  assert.ok(edits.length > 0, "expected an editMessageText screen");
  return edits.at(-1)!.text;
}

function sizes() {
  notUsed();
}
function notUsed() {}

test("hub /model provider screen renders only Core availableProviders", async () => {
  const { chat, st } = seed("intro");
  assert.equal(await tap(chat, "iva_model:chg"), true);
  assert.equal(st.step, "provider");
  const screen = lastEdit();
  assert.match(screen, /iva_model:prov:opencode/u);
  assert.match(screen, /iva_model:prov:openrouter/u);
  assert.match(screen, /iva_model:prov:custom/u);
  assert.doesNotMatch(screen, /iva_model:prov:(ollama|antigravity|claude|codex)/u);
  assert.doesNotMatch(screen, /Ollama|Antigravity|Claude|OpenAI \(подписка\)/u);
  assert.ok(routeHeaders.every((h) => h === "hub-secret"));
});

test("hub stale CLI/ollama/claude/codex callbacks fail closed without CLI spawn or route calls", async () => {
  const marker = join(root, "spawned");
  const fake = join(root, "agy");
  writeFileSync(fake, `#!/bin/sh\ntouch ${marker}\nexit 0\n`, { mode: 0o755 });
  const previousCommand = process.env.ANTIGRAVITY_COMMAND;
  process.env.ANTIGRAVITY_COMMAND = fake;
  try {
    for (const provider of ["antigravity", "ollama", "claude", "codex"]) {
      routeCalls = [];
      const { chat, st } = seed("provider");
      assert.equal(await tap(chat, `iva_model:prov:${provider}`), true);
      const screen = lastEdit();
      assert.match(screen, /unavailable in hub mode/iu, provider);
      assert.equal(routeCalls.length, 0, provider);
      assert.equal(st.step, "provider", provider);
    }
    routeCalls = [];
    const login = seed("cli_status", { provider: "antigravity" });
    assert.equal(await tap(login.chat, "iva_model:login"), true);
    assert.match(lastEdit(), /unavailable in hub mode/iu);
    assert.equal(routeCalls.length, 0);
    assert.equal(existsSync(marker), false, "no agy spawn in hub mode");
  } finally {
    if (previousCommand === undefined) delete process.env.ANTIGRAVITY_COMMAND;
    else process.env.ANTIGRAVITY_COMMAND = previousCommand;
  }
});

test("hub opencode existing key skips prompt, lists via Core without key, saves with no key/base", async () => {
  const { chat, st } = seed("provider");
  assert.equal(await tap(chat, "iva_model:prov:opencode"), true);
  assert.equal(st.step, "models");
  assert.match(lastEdit(), /Choose a model:/u);
  const list = routeCalls.find((c) => c.action === "list-models");
  assert.ok(list);
  assert.equal(list.provider, "opencode");
  assert.equal(Object.hasOwn(list, "key"), false);
  assert.equal(Object.hasOwn(list, "base"), false);
  assert.deepEqual(
    (st.modelOptions as Array<{ id: string }>).map((m) => m.id),
    ["deepseek-v4.1-flash", "kimi-k3"],
  );
  assert.equal(await tap(chat, "iva_model:m:0"), true);
  assert.equal(st.step, "effort");
  assert.equal(await tap(chat, "iva_model:eff:low"), true);
  assert.equal(st.step, "saved");
  const save = routeCalls.find((c) => c.action === "save");
  assert.ok(save);
  assert.deepEqual(save, {
    action: "save",
    flow: "model",
    provider: "opencode",
    model: "deepseek-v4.1-flash",
    effort: "low",
  });
  assert.equal(readFileSync(pollEnvPath, "utf8"), stalePollEnv);
});

test("hub custom uses Core base and preserves existing key/base when saving unchanged", async () => {
  const custom = coreState.availableProviders.find((p) => p.id === "custom")!;
  custom.hasKey = true;
  const { chat, st } = seed("provider");
  assert.equal(await tap(chat, "iva_model:prov:custom"), true);
  assert.equal(st.step, "models");
  const list = routeCalls.find((c) => c.action === "list-models");
  assert.ok(list);
  assert.equal(list.provider, "custom");
  assert.equal(list.base, "https://api.example.com/v1");
  assert.equal(Object.hasOwn(list, "key"), false);
  // custom models have no reasoning levels -> immediate save
  assert.equal(await tap(chat, "iva_model:m:0"), true);
  assert.equal(st.step, "saved");
  const save = routeCalls.find((c) => c.action === "save");
  assert.ok(save);
  assert.equal(save.provider, "custom");
  assert.equal(save.model, "vendor/model");
  assert.equal(Object.hasOwn(save, "key"), false);
  assert.equal(Object.hasOwn(save, "base"), false);
  assert.equal(readFileSync(pollEnvPath, "utf8"), stalePollEnv);
});

test("hub custom missing key hides No key button and rejects the nokey callback", async () => {
  const custom = coreState.availableProviders.find((p) => p.id === "custom")!;
  custom.hasKey = false;
  const { chat, st } = seed("provider");
  assert.equal(await tap(chat, "iva_model:prov:custom"), true);
  assert.equal(st.step, "awaiting_key");
  assert.doesNotMatch(lastEdit(), /iva_model:nokey/u);
  assert.equal(await tap(chat, "iva_model:nokey"), false);
  assert.equal(st.step, "awaiting_key");
  assert.notEqual((st as unknown as { dropKey?: boolean }).dropKey, true);
});

test("hub missing key verification routes through Core check-key and sends entered key on save", async () => {
  const opencode = coreState.availableProviders.find((p) => p.id === "opencode")!;
  opencode.hasKey = false;
  const { chat, st } = seed("provider");
  assert.equal(await tap(chat, "iva_model:prov:opencode"), true);
  assert.equal(st.step, "awaiting_key");
  checkKeyReject = "bad-key-123";
  await wizards.handleWizardText(
    { chat: { id: chat }, message_id: 21, text: "bad-key-123" },
    st as never,
  );
  assert.match(lastEdit(), /Key rejected/u);
  assert.ok(routeCalls.some((c) => c.action === "check-key" && c.key === "bad-key-123"));
  assert.equal(st.step, "awaiting_key");
  await wizards.handleWizardText(
    { chat: { id: chat }, message_id: 22, text: "good-key-456" },
    st as never,
  );
  assert.equal(st.step, "models");
  const list = routeCalls.filter((c) => c.action === "list-models").at(-1);
  assert.equal(list?.key, "good-key-456");
  assert.equal(await tap(chat, "iva_model:m:0"), true);
  assert.equal(await tap(chat, "iva_model:eff:low"), true);
  const save = routeCalls.filter((c) => c.action === "save").at(-1);
  assert.equal(save?.key, "good-key-456");
  assert.equal(readFileSync(pollEnvPath, "utf8"), stalePollEnv);
});

test("hub /think reads Core config and saves effort through Core without poll.env", async () => {
  seq += 1;
  const chat = CHAT + seq;
  await wizards.handleThinkCmd(chat, USER);
  const thinkState = wizards.getWizard(chat, USER) as unknown as Record<string, unknown>;
  assert.equal(thinkState.provider, "opencode");
  assert.equal(thinkState.model, "deepseek-v4.1-flash");
  assert.equal(thinkState.step, "effort");
  assert.deepEqual(thinkState.efforts, ["low", "medium", "high"]);
  assert.match(lastEdit(), /deepseek-v4\.1-flash: high/u);
  const list = routeCalls.find((c) => c.action === "list-models");
  assert.ok(list);
  assert.equal(list.provider, "opencode");
  assert.equal(Object.hasOwn(list, "key"), false);
  assert.equal(
    await tap(chat, "iva_think:eff:low", Number(thinkState.msgId)),
    true,
  );
  const save = routeCalls.find((c) => c.action === "save");
  assert.ok(save);
  assert.deepEqual(save, {
    action: "save",
    flow: "think",
    provider: "opencode",
    model: "deepseek-v4.1-flash",
    effort: "low",
  });
  assert.equal(readFileSync(pollEnvPath, "utf8"), stalePollEnv);
});

test("hub Same as Iva calls Core save helperSame on the chat model and clears HELPER_MODEL", async () => {
  const { chat, st } = seed("models", {
    provider: "opencode",
    model: "kimi-k3",
    helperModel: true,
    coreConfig: {
      provider: "opencode",
      providerIsValid: true,
      providerLabel: "opencode",
      model: "deepseek-v4.1-flash",
      helperModel: "kimi-k3",
      effort: "high",
      adjustableThinking: true,
      availableProviders: coreState.availableProviders,
    },
  });
  assert.equal(await tap(chat, "iva_model:helper-same"), true);
  const save = routeCalls.find((c) => c.action === "save");
  assert.ok(save);
  assert.deepEqual(save, {
    action: "save",
    flow: "model",
    provider: "opencode",
    model: "deepseek-v4.1-flash",
    helperSame: true,
  });
  assert.equal(coreState.helperModel, null);
  assert.equal(readFileSync(pollEnvPath, "utf8"), stalePollEnv);
});

test("standalone pickCliProvider fails fast when agy is missing from PATH", async () => {
  const previousHub = process.env.HILBERT_HUB_MODE;
  const previousCommand = process.env.ANTIGRAVITY_COMMAND;
  delete process.env.HILBERT_HUB_MODE;
  process.env.ANTIGRAVITY_COMMAND = join(root, "missing-agy-binary");
  try {
    const { chat, st } = seed("provider");
    const started = Date.now();
    assert.equal(await wizards.wizardPickProvider(st as never, "antigravity"), true);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1500, `pickCliProvider hung for ${elapsed}ms`);
    assert.match(lastEdit(), /Antigravity CLI \(agy\)|not found|Install/u);
  } finally {
    if (previousHub === undefined) delete process.env.HILBERT_HUB_MODE;
    else process.env.HILBERT_HUB_MODE = previousHub;
    if (previousCommand === undefined) delete process.env.ANTIGRAVITY_COMMAND;
    else process.env.ANTIGRAVITY_COMMAND = previousCommand;
  }
});
