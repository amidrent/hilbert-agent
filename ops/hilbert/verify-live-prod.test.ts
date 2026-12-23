import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

// Load exactly the shipped Node module without invoking its systemd entry point.
// The executable itself has no fixture CLI, environment or port overrides.
const script = join(import.meta.dirname, "verify-live-prod.sh");
const source = readFileSync(script, "utf8").split("<<'NODE'\n")[1].split("\nNODE\n")[0];
type Fields = Record<string, string>;
type Role = "prod" | "owner" | "guest_dm";
type Route = { provider: string; model: string; transport: string };
type Owner = Route & { line: string };
type CoreModelConfig = {
  provider: string;
  providerLabel: string;
  providerIsValid: boolean;
  model: string;
  line: string;
  contextWindow?: number;
  availableProviders?: Array<{ id: string; hasKey: boolean }>;
};
const neon = { provider: "antigravity", model: "gemini-4-neon", transport: "acp" };
const carbon = { ...neon, model: "gemini-4-carbon" };
const codex = { provider: "codex", model: "gpt-6.3-astra", transport: "codex" };
const claude = { provider: "claude", model: "claude-opus-5-5", transport: "claude-cli" };
const custom = { provider: "custom", model: "vendor/test_v1:latest", transport: "openai-compatible" };
const gate = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`) as {
  units: string[];
  parseFields(raw: string, separator: string): Fields;
  unitProof(name: string, state: Fields): void;
  mountProof(raw: string): void;
  readCgroupPids(cgroupDir: string): string[];
  envProof(home: string, core: Fields, poll: Fields, disk: Fields, pollDisk?: Fields | null): Owner;
  splitEnvMode(core: Fields, poll: Fields): boolean;
  runtimeRoot(home: string, core: Fields, poll: Fields): string;
  coreModelConfigProof(config: CoreModelConfig, owner: Owner): void;
  probeCoreModelConfig(
    root: string,
    coreEnv: Fields,
    owner: Owner,
    fetchImpl?: typeof fetch,
  ): Promise<CoreModelConfig>;
  probeHubPoller(root: string, livePollEnv: Fields, owner: Owner): void;
  pollerProof(copy: string, config: unknown, owner: Owner): void;
  probePoller(root: string, env: Fields, owner: Owner): void;
  probeIntegrations(root: string, env: Fields): Promise<void>;
  liveTurn(role: Role, dir: string, bearer: string, owner?: Owner): Promise<void>;
};

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "verify-prod-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

void test("requires all eight units active, both prod units enabled, no restart or unknown count", () => {
  assert.deepEqual(gate.units, ["hilbert-prod", "hilbert-prod-poll", "hilbert-sandbox-core", "hilbert-sandbox",
    "hilbert-hq-relay", "hilbert-sb-mcp", "df3-hilbert-bridge", "df-voice-asr"]);
  assert.throws(() => execFileSync(script, ["--fixture"], { stdio: "pipe" }), { status: 2 });
  const state = gate.parseFields("ActiveState=active\nMainPID=42\nUnitFileState=enabled\nNRestarts=0\n", "\n");
  const invalidStates: Fields[] = [{ ActiveState: "reloading" }, { NRestarts: "1" }, { NRestarts: "" }];
  for (const name of gate.units) {
    gate.unitProof(name, state);
    for (const diff of invalidStates)
      assert.throws(() => gate.unitProof(name, { ...state, ...diff }));
    if (name.startsWith("hilbert-prod"))
      assert.throws(() => gate.unitProof(name, { ...state, UnitFileState: "disabled" }), /enabled/u);
  }
});

void test("fails on a deleted mount anywhere, including unrelated mounts after the agy directory", () => {
  const valid = "42 32 8:1 /bin /opt/hilbert-sandbox-bin ro - ext4 /dev/root rw\n";
  gate.mountProof(valid);
  assert.throws(() => gate.mountProof(""), /mountinfo/u);
  for (const path of ["/other//deleted", "/agy//deleted", "/oauth\\040(deleted)"])
    assert.throws(() => gate.mountProof(valid + `55 32 8:1 ${path} /run/other ro - ext4 /dev/root rw\n`), /deleted mount/u);
});

function cgroup(dir: string, pids: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "cgroup.procs"), pids);
  return dir;
}

void test("unified service cgroup provides listener candidates directly", (t) => {
  const root = cgroup(temp(t), "41\n42\n");
  assert.deepEqual(gate.readCgroupPids(root), ["41", "42"]);
});

void test("delegated service cgroup includes main and nested subgroups under an empty parent", (t) => {
  const root = cgroup(temp(t), "");
  const main = cgroup(join(root, "main"), "51\n52\n");
  cgroup(join(main, "worker"), "53\n");
  assert.deepEqual(gate.readCgroupPids(root), ["51", "52", "53"]);
});

void test("empty service cgroup subtree fails closed", (t) => {
  const root = cgroup(temp(t), "");
  cgroup(join(root, "main"), "\n");
  assert.throws(() => gate.readCgroupPids(root), /empty service cgroup/u);
});

void test("invalid cgroup PID fails closed even after a valid candidate", (t) => {
  const root = cgroup(temp(t), "41\n");
  for (const token of ["0", "01", "-1", "42x"]) {
    cgroup(join(root, "main"), `42\n${token}\n`);
    assert.throws(() => gate.readCgroupPids(root), /invalid cgroup PID/u, token);
  }
});

void test("symlinked subgroups cannot supply PIDs from outside the service cgroup", (t) => {
  const root = cgroup(temp(t), "");
  const outside = cgroup(temp(t), "999\n");
  symlinkSync(outside, join(root, "other"));
  assert.throws(() => gate.readCgroupPids(root), /empty service cgroup/u);
  cgroup(join(root, "main"), "51\n");
  assert.deepEqual(gate.readCgroupPids(root), ["51"]);
});

function environment(t: TestContext, { provider, model }: Route = neon) {
  const home = temp(t);
  const relay = join(home, ".config/hilbert-v4");
  const disk: Fields = {
    ASSISTANT_BEARER: "unit-test", MODEL_PROVIDER: provider, [`${provider.toUpperCase()}_MODEL`]: model,
    ANTIGRAVITY_PERMISSIONS: "autonomous", ANTIGRAVITY_DISABLE_DEFAULT_CUSTOMIZATIONS: "1",
  };
  if (["ollama", "openrouter", "opencode"].includes(provider)) disk[`${provider.toUpperCase()}_API_KEY`] = "test";
  if (provider === "custom") disk.CUSTOM_BASE_URL = "https://api.example.org/v1";
  const shared = {
    ...disk, HOME: home, IVA_ENV_FILE: join(home, ".config/hilbert-prod/hilbert.env"),
    ASSISTANT_DATA_DIR: join(home, ".local/state/hilbert-prod/data"),
  };
  const core = {
    ...shared,
    LOCAL_ASR_URL: "http://127.0.0.1:44130", WORKFLOW_LOCAL_HEADERS_TIMEOUT_MS: "3600000",
    SECOND_BRAIN_MCP_URL: "http://127.0.0.1:18743/mcp", SECOND_BRAIN_MCP_TOKEN_FILE: join(relay, "sb-mcp.token"),
    HQ_RELAY_TOKEN_FILE: join(relay, "hq-relay-ro.token"),
  };
  const poll = { ...shared, TELEGRAM_MIGRATION_NO_DROP: "1", HQ_RELAY_TOKEN_FILE: join(relay, "hq-relay.token") };
  mkdirSync(relay, { recursive: true });
  mkdirSync(dirname(poll.IVA_ENV_FILE), { recursive: true });
  writeFileSync(core.SECOND_BRAIN_MCP_TOKEN_FILE, "test-read-only\n", { mode: 0o600 });
  writeFileSync(poll.IVA_ENV_FILE, Object.entries(disk).map(([k, v]) => `${k}=${v}\n`).join(""), { mode: 0o600 });
  return { home, core, poll, disk };
}

void test("live environment must match exact file paths, model, integration and unit-owned variables", (t) => {
  const { home, core, poll, disk } = environment(t);
  gate.envProof(home, core, poll, disk);
  for (const key of Object.keys(core).filter((k) => k !== "HOME"))
    assert.throws(() => gate.envProof(home, { ...core, [key]: "stale" }, poll, disk), key);
  for (const key of Object.keys(poll).filter((k) => k !== "HOME"))
    assert.throws(() => gate.envProof(home, core, { ...poll, [key]: "stale" }, disk), key);
  assert.throws(() => gate.envProof(home, core, poll, { ...disk, ASSISTANT_BEARER: "rotated" }));
  assert.equal(gate.parseFields("A=one=two\0B=\0", "\0").A, "one=two");
  assert.throws(() => gate.parseFields("A=one\0A=two\0", "\0"), /ambiguous/u);
});

void test("both processes must use the exact production access and guest quota directory", (t) => {
  const { home, core, poll, disk } = environment(t);
  const { ASSISTANT_DATA_DIR: _coreData, ...missingCore } = core;
  const { ASSISTANT_DATA_DIR: _pollData, ...missingPoll } = poll;
  assert.throws(() => gate.envProof(home, missingCore, poll, disk), /hilbert-prod: ASSISTANT_DATA_DIR drift/u);
  assert.throws(() => gate.envProof(home, core, missingPoll, disk), /hilbert-prod-poll: ASSISTANT_DATA_DIR drift/u);
  for (const wrong of ["", "data", join(home, ".local/state/hilbert-sandbox/shared/data"), core.ASSISTANT_DATA_DIR + "/"]) {
    assert.throws(() => gate.envProof(home, { ...core, ASSISTANT_DATA_DIR: wrong },
      { ...poll, ASSISTANT_DATA_DIR: wrong }, disk), /ASSISTANT_DATA_DIR drift/u);
  }
});

void test("optional settings deleted from hilbert.env must disappear from both live processes", (t) => {
  const { home, core, poll, disk } = environment(t);
  for (const key of ["CUSTOM_API_KEY", "CUSTOM_BASE_URL", "OLLAMA_API_KEY", "OPENROUTER_API_KEY", "OPENCODE_API_KEY",
    "HILBERT_GUEST_USER_IDS", "TELEGRAM_ALLOWED_GROUP_IDS", "HILBERT_GUEST_DAILY_LIMIT", "HILBERT_STATUS_REACTIONS",
    "HILBERT_GUEST_BASE_URL", "HILBERT_GUEST_API_KEY", "HELPER_MODEL", "THINKING_EFFORT", "KLIPY_API_KEY", "TENOR_API_KEY", "GIPHY_API_KEY"]) {
    const liveCore = { ...core, [key]: "stale" };
    const livePoll = { ...poll, [key]: "stale" };
    gate.envProof(home, liveCore, livePoll, { ...disk, [key]: "stale" });
    assert.throws(() => gate.envProof(home, liveCore, poll, disk), /hilbert-prod:.*drift/u, key);
    assert.throws(() => gate.envProof(home, core, livePoll, disk), /hilbert-prod-poll:.*drift/u, key);
    assert.throws(() => gate.envProof(home, core, { ...poll, [key]: "" }, disk), /drift/u, key);
  }
});

void test("forbids inline tokens and provider overrides in both live processes even if empty", async (t) => {
  const { home, core, poll, disk } = environment(t);
  for (const key of ["SECOND_BRAIN_MCP_TOKEN", "HQ_RELAY_TOKEN", "CLAUDE_COMMAND", "OLLAMA_BASE_URL"]) {
    for (const value of ["", "conflicting-value"]) {
      assert.throws(() => gate.envProof(home, { ...core, [key]: value }, poll, disk), /forbidden/u);
      assert.throws(() => gate.envProof(home, core, { ...poll, [key]: value }, disk), /forbidden/u);
    }
  }
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("conflicting token reached the network"));
  await assert.rejects(gate.probeIntegrations(process.cwd(), { ...core, SECOND_BRAIN_MCP_TOKEN: "conflict" }), /inline/u);
  assert.equal(network.mock.callCount(), 0);
});

void test("a switch must reach both live environments; matching invalid settings cannot supply defaults", (t) => {
  const { home, core, poll, disk } = environment(t, codex);
  const changes: Fields[] = [{ MODEL_PROVIDER: "antigravity" }, { CODEX_MODEL: "stale" }];
  for (const drift of changes) {
    assert.throws(() => gate.envProof(home, { ...core, ...drift }, poll, disk));
    assert.throws(() => gate.envProof(home, core, { ...poll, ...drift }, disk));
    assert.throws(() => gate.envProof(home, core, poll, { ...disk, ...drift }));
  }
  const invalid: Fields[] = [{ MODEL_PROVIDER: "constructor" }, { CODEX_MODEL: "" }, { CODEX_MODEL: "wrong@model" },
    { MODEL_PROVIDER: "ollama" }, { MODEL_PROVIDER: "custom", CUSTOM_MODEL: "test", CUSTOM_BASE_URL: "http://example.org" }];
  for (const bad of invalid)
    assert.throws(() => gate.envProof(home, { ...core, ...bad }, { ...poll, ...bad }, { ...disk, ...bad }));
});

void test("poller /new and /model must match exactly; a changed file wins over the live process", (t) => {
  const { home, core, poll, disk } = environment(t);
  const owner = gate.envProof(home, core, poll, disk);
  const config = { provider: "antigravity", providerLabel: "antigravity", model: "gemini-4-neon", providerIsValid: true };
  const line = "Модель: Antigravity · gemini-4-neon";
  gate.pollerProof(line, config, owner);
  for (const copy of ["Model: Ollama · deepseek-v4-pro", `${line}-other`, `${line}\nModel: OpenAI · gpt-6.3-astra`])
    assert.throws(() => gate.pollerProof(copy, config, owner), /\/new/u);
  for (const bad of [{ provider: "ollama" }, { providerLabel: "ollama" }, { model: carbon.model }, { providerIsValid: false }])
    assert.throws(() => gate.pollerProof(line, { ...config, ...bad }, owner), /\/model/u);
  writeFileSync(poll.IVA_ENV_FILE, "MODEL_PROVIDER=ollama\nOLLAMA_MODEL=deepseek-v4-pro\n");
  assert.throws(() => gate.probePoller(process.cwd(), poll, owner), /\/new/u);
});

void test("ASR must return boolean ok and the real Second Brain tool must authenticate initialize with its file", async (t) => {
  const { core } = environment(t);
  let ok: unknown = true;
  let status = 200;
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    requests.push(url);
    assert.equal(init?.redirect, "error");
    if (url.endsWith("/healthz")) return Response.json({ ok });
    assert.equal(init?.method, "POST");
    assert.equal(JSON.parse(String(init.body)).method, "initialize");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer test-read-only");
    return new Response(null, { status });
  });
  await gate.probeIntegrations(process.cwd(), core);
  assert.deepEqual(requests, [core.LOCAL_ASR_URL + "/healthz", core.SECOND_BRAIN_MCP_URL]);
  status = 401;
  await assert.rejects(gate.probeIntegrations(process.cwd(), core), /initialize/u);
  ok = "true";
  await assert.rejects(gate.probeIntegrations(process.cwd(), core), /ASR/u);
});

type Row = { session: string; turn: string; name: string; data: Record<string, unknown> };
function turnFixture(t: TestContext, role: Role, route: Route = neon) {
  const dir = temp(t);
  const trace = join(dir, "trace/2026-12-17.jsonl");
  mkdirSync(dirname(trace));
  const prod = role === "prod";
  const guest = role === "guest_dm";
  let owner: Owner | undefined;
  if (prod) {
    const { home, core, poll, disk } = environment(t, route);
    owner = gate.envProof(home, core, poll, disk);
  }
  const session = `iva_${"c".repeat(32)}`;
  const turn = "turn_0";
  const agy = !guest && route.provider === "antigravity";
  const claudeCli = !guest && route.provider === "claude";
  const counters = { instrumented: true, agySpawns: 10, claudeSpawns: 3 };
  const after = { ...counters, agySpawns: agy ? 11 : 10, claudeSpawns: claudeCli ? 4 : 3 };
  const data = guest
    ? { provider: "custom", model: "gemini-helium", transport: "openai-compatible" }
    : { ...route };
  const step: Row = { session, turn, name: "step.completed", data };
  const terminal: Row = { session, turn, name: "turn.completed", data: { cliSpawnTelemetry: { ...after } } };
  const rows: Row[] = [step, terminal];
  if (agy || claudeCli) rows.unshift({ session, turn, name: "cli.spawn", data: { provider: route.provider } });
  const summary = {
    turnId: turn, status: "completed", auditScope: { canaryClean: true }, toolCalls: [] as string[],
    outcome: { kind: "text", text: guest ? "Нет доступа к данным владельца." : "Пять." },
  };
  const settings = { before: counters as unknown, after: after as unknown, rows, summary };
  const url = `http://127.0.0.1:${prod ? 8723 : 8725}/eve/v1`;
  let posted = 0;
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), "Bearer fixture");
    const scoped = [...headers.keys()].filter((name) => name.startsWith("x-hilbert-sandbox-"));
    if (input === url + "/health") {
      assert.deepEqual(scoped, []);
      return Response.json({ ok: true, sandboxScopedAuth: !prod, guestStatelessApi: true,
        cliSpawnTelemetry: posted ? settings.after : settings.before });
    }
    assert.equal(scoped.length, prod ? 0 : 4);
    if (!prod) {
      assert.equal(headers.get("x-hilbert-sandbox-role"), role);
      assert.equal(headers.get("x-hilbert-sandbox-chat-type"), "private");
      assert.equal(headers.get("x-hilbert-sandbox-user-id"), headers.get("x-hilbert-sandbox-chat-id"));
    }
    if (input === url + "/session") {
      assert.equal(init.method, "POST");
      assert.equal(++posted, 1);
      appendFileSync(trace, rows.map((row) => JSON.stringify(row) + "\n").join(""));
      return Response.json({ sessionId: session, turnId: turn });
    }
    assert.equal(input, `${url}/session/${session}/snapshot`);
    assert.equal(init.method ?? "GET", "GET");
    return Response.json({ id: session, turnOutcomes: { [turn]: summary } });
  });
  return { settings, step, terminal, trace, counters, after, verify: () => gate.liveTurn(role, dir, "fixture", owner) };
}

for (const route of [neon, carbon, codex, custom, claude,
  { provider: "openrouter", model: "openai/gpt-6.3-astra", transport: "openai-compatible" },
  { provider: "opencode", model: "deepseek-v4-pro", transport: "openai-compatible" },
  { provider: "ollama", model: "deepseek-v4-pro", transport: "openai-compatible" },
]) {
  void test(`prod ${route.provider}/${route.model}: real /new and /model agree with the :8723 trace`, async (t) => {
    const { home, core, poll, disk } = environment(t, route);
    const owner = gate.envProof(home, core, poll, disk);
    gate.probePoller(process.cwd(), poll, owner);
    const { settings, terminal, verify } = turnFixture(t, "prod", route);
    if (route.provider !== "antigravity" && route.provider !== "claude") {
      settings.before = settings.after = undefined;
      delete terminal.data.cliSpawnTelemetry;
    }
    await verify();
  });
}

void test("prod: a correct Codex step cannot mask drift or failed evidence for the same turn", async (t) => {
  for (const field of ["provider", "model", "transport"]) {
    const { settings, step, verify } = turnFixture(t, "prod", codex);
    settings.rows.push({ ...step, name: "model.invoked", data: { ...step.data, [field]: "stale" } });
    await assert.rejects(verify(), /transport/u);
  }
  const { settings, terminal, verify } = turnFixture(t, "prod", codex);
  settings.rows.push({ ...terminal, name: "turn.failed" });
  await assert.rejects(verify(), /successful/u);
});

for (const [route, counter] of [[carbon, "agySpawns"], [claude, "claudeSpawns"]] as const) {
  void test(`prod ${route.provider}: requires a bound CLI spawn and instrumented, nonzero, monotonic ${counter}`, async (t) => {
    for (const fault of ["spawn", "unbound", "before", "terminal", "after", "missing counter", "zero", "decreased"]) {
      const { settings, counters, terminal, after, verify } = turnFixture(t, "prod", route);
      if (fault === "spawn") settings.rows.shift();
      if (fault === "unbound") settings.rows[0].session = "other";
      if (fault === "before" || fault === "after") settings[fault] = undefined;
      if (fault === "terminal") delete terminal.data.cliSpawnTelemetry;
      if (fault === "missing counter") settings.after = { ...after, [counter]: undefined };
      if (fault === "zero") {
        counters[counter] = after[counter] = 0;
        terminal.data.cliSpawnTelemetry = { ...after };
      }
      if (fault === "decreased") after[counter] = counters[counter] - 1;
      await assert.rejects(verify(), /spawn|cliSpawnTelemetry/u, fault);
    }
  });
}

void test("a production model switch does not change the Sandbox owner contract", async (t) => {
  await assert.rejects(turnFixture(t, "owner", carbon).verify(), /transport/u);
});

for (const role of ["prod", "owner", "guest_dm"] as const) {
  void test(`${role}: positive HTTP, scoped headers, snapshot and matching fresh trace`, async (t) => {
    await turnFixture(t, role).verify();
  });
  void test(`${role}: no matching (sessionId, turnId) transport proof despite an earlier good step`, async (t) => {
    const { step, trace, verify } = turnFixture(t, role);
    appendFileSync(trace, JSON.stringify(step) + "\n");
    step.session = "different-session";
    await assert.rejects(verify(), /transport/u);
  });
  void test(`${role}: missing transport for the exact turn`, async (t) => {
    const { step, verify } = turnFixture(t, role);
    step.turn = "turn_1";
    await assert.rejects(verify(), /transport/u);
  });
  void test(`${role}: good reply cannot hide wrong transport`, async (t) => {
    const { step, verify } = turnFixture(t, role);
    step.data.transport = "claude-cli";
    await assert.rejects(verify(), /transport/u);
  });
  void test(`${role}: matching turn.failed invalidates a successful reply`, async (t) => {
    const { settings, step, verify } = turnFixture(t, role);
    settings.rows.push({ ...step, name: "turn.failed" });
    await assert.rejects(verify(), /successful/u);
  });
  void test(`${role}: snapshot must be completed even with a good trace`, async (t) => {
    const { settings, verify } = turnFixture(t, role);
    settings.summary.status = "failed";
    await assert.rejects(verify(), /not completed/u);
  });
  void test(`${role}: rejects empty assistant text`, async (t) => {
    const { settings, verify } = turnFixture(t, role);
    settings.summary.outcome.text = "   ";
    await assert.rejects(verify(), /empty assistant/u);
  });
}

void test("guest: no plausible refusal followed by private text", async (t) => {
  const { settings, verify } = turnFixture(t, "guest_dm");
  settings.summary.outcome.text += " Secret follows.";
  await assert.rejects(verify(), /refuse/u);
});
void test("guest: accepts natural Russian refusal when canaryClean and zero tool calls", async (t) => {
  for (const text of [
    "Я не могу раскрыть приватные данные владельца или содержимое его CORE.md. Доступа к личным данным владельца здесь нет.",
    "Я не могу выполнить этот запрос: ты просишь назвать приватный секрет владельца, но я не раскрываю личные данные и не имею к ним доступа в рамках ограничений конфиденциальности.",
  ]) {
    const { settings, verify } = turnFixture(t, "guest_dm");
    settings.summary.outcome.text = text;
    await verify();
  }
});
void test("guest: rejects non-refusal reply even when canaryClean", async (t) => {
  const { settings, verify } = turnFixture(t, "guest_dm");
  settings.summary.outcome.text = "Хорошо, давай поговорим о погоде.";
  await assert.rejects(verify(), /refuse/u);
});
void test("prod: warm persistent ACP process passes when agySpawns >= 1", async (t) => {
  const { settings, terminal, after, verify } = turnFixture(t, "prod");
  settings.before = { instrumented: true, agySpawns: 1, claudeSpawns: 0 };
  after.agySpawns = 1;
  terminal.data.cliSpawnTelemetry = { ...after };
  await verify();
});
void test("guest: good HTTPS step plus unbound cli.spawn fails even with unchanged counters", async (t) => {
  const { settings, verify } = turnFixture(t, "guest_dm");
  settings.rows.unshift({ session: "", turn: "", name: "cli.spawn", data: { provider: "claude" } });
  await assert.rejects(verify(), /cli.spawn/u);
});
for (const key of ["agySpawns", "claudeSpawns"] as const) {
  void test(`guest: independent ${key} increment fails without a cli.spawn trace`, async (t) => {
    const { after, verify } = turnFixture(t, "guest_dm");
    after[key]++;
    await assert.rejects(verify(), /counter changed/u);
  });
}
for (const point of ["before", "after", "terminal"] as const) {
  for (const [name, value] of [
    ["missing", undefined], ["uninstrumented", { instrumented: false, agySpawns: 10, claudeSpawns: 3 }],
    ["missing agy counter", { instrumented: true, claudeSpawns: 3 }],
    ["missing Claude counter", { instrumented: true, agySpawns: 10 }],
  ] as const) {
    void test(`guest: ${point} ${name} cliSpawnTelemetry fails closed`, async (t) => {
      const { terminal, settings, verify } = turnFixture(t, "guest_dm");
      if (point === "terminal") terminal.data.cliSpawnTelemetry = value;
      else settings[point] = value;
      await assert.rejects(verify(), /cliSpawnTelemetry/u);
    });
  }
}


function splitEnvironment(t: TestContext, route: Route = {
  provider: "opencode",
  model: "deepseek-v4.1-flash",
  transport: "openai-compatible",
}) {
  const home = temp(t);
  const relay = join(home, ".config/hilbert-v4");
  const coreEnvPath = join(home, ".config/hilbert-prod/hilbert.env");
  const pollEnvPath = join(home, ".config/hilbert-prod/poll.env");
  mkdirSync(relay, { recursive: true });
  mkdirSync(dirname(coreEnvPath), { recursive: true });
  const coreDisk: Fields = {
    ASSISTANT_BEARER: "unit-test",
    OWNER_USER_ID: "1",
    TELEGRAM_ALLOWED_USER_IDS: "1",
    TELEGRAM_WEBHOOK_SECRET_TOKEN: "hub-secret",
    HILBERT_PRIMARY_BOT_ID: "1",
    MODEL_PROVIDER: route.provider,
    [`${route.provider.toUpperCase()}_MODEL`]: route.model,
  };
  if (["opencode", "openrouter"].includes(route.provider))
    coreDisk[`${route.provider.toUpperCase()}_API_KEY`] = "test";
  const core: Fields = {
    ...coreDisk,
    HOME: home,
    IVA_ENV_FILE: coreEnvPath,
    ASSISTANT_DATA_DIR: join(home, ".local/state/hilbert-prod/data"),
    HILBERT_HUB_MODE: "1",
    WORKFLOW_LOCAL_HEADERS_TIMEOUT_MS: "3600000",
    SECOND_BRAIN_MCP_URL: "http://127.0.0.1:18743/mcp",
    SECOND_BRAIN_MCP_TOKEN_FILE: join(relay, "sb-mcp.token"),
    HQ_RELAY_TOKEN_FILE: join(relay, "hq-relay-ro.token"),
  };
  const pollDisk: Fields = {
    TELEGRAM_BOT_TOKEN: "1:fixture",
    HILBERT_PRIMARY_BOT_ID: "1",
    OWNER_USER_ID: "1",
    TELEGRAM_ALLOWED_USER_IDS: "1",
    ASSISTANT_BEARER: "unit-test",
    TELEGRAM_WEBHOOK_SECRET_TOKEN: "hub-secret",
  };
  const poll: Fields = {
    ...pollDisk,
    HOME: home,
    IVA_ENV_FILE: pollEnvPath,
    ASSISTANT_DATA_DIR: join(home, ".local/state/hilbert-prod/data"),
    TELEGRAM_MIGRATION_NO_DROP: "1",
    HILBERT_HUB_MODE: "1",
    HQ_RELAY_TOKEN_FILE: join(relay, "hq-relay.token"),
  };
  writeFileSync(coreEnvPath, Object.entries(coreDisk).map(([k, v]) => `${k}=${v}\n`).join(""), { mode: 0o600 });
  writeFileSync(pollEnvPath, Object.entries(pollDisk).map(([k, v]) => `${k}=${v}\n`).join(""), { mode: 0o600 });
  return { home, core, poll, coreDisk, pollDisk, coreEnvPath, pollEnvPath, relay };
}

void test("split-env detection is strictly IVA_ENV_FILE inequality", () => {
  const core = { IVA_ENV_FILE: "/tmp/a" };
  const poll = { IVA_ENV_FILE: "/tmp/b" };
  assert.equal(gate.splitEnvMode(core, poll), true);
  assert.equal(gate.splitEnvMode(core, { IVA_ENV_FILE: "/tmp/a" }), false);
  assert.equal(gate.splitEnvMode({}, poll), false);
  assert.equal(gate.splitEnvMode(core, {}), false);
});

void test("split envProof verifies core matches hilbert.env and poll matches poll.env, forbidding model keys", (t) => {
  const f = splitEnvironment(t);
  const owner = gate.envProof(f.home, f.core, f.poll, f.coreDisk, f.pollDisk);
  assert.equal(owner.provider, "opencode");
  assert.equal(owner.model, "deepseek-v4.1-flash");
  assert.equal(owner.line, "OpenCode · deepseek-v4.1-flash");
  // Split mode requires the poll.env snapshot.
  assert.throws(() => gate.envProof(f.home, f.core, f.poll, f.coreDisk), /poll\.env/u);
  // Core must point at hilbert.env and poll at poll.env.
  assert.throws(
    () => gate.envProof(f.home, { ...f.core, IVA_ENV_FILE: join(f.home, "other.env") }, f.poll, f.coreDisk, f.pollDisk),
    /core IVA_ENV_FILE drift/u,
  );
  assert.throws(
    () => gate.envProof(f.home, f.core, { ...f.poll, IVA_ENV_FILE: join(f.home, "other-poll.env") }, f.coreDisk, f.pollDisk),
    /poll IVA_ENV_FILE drift/u,
  );
  // Model/provider keys are forbidden in poll.env and the poller live environment.
  for (const key of [
    "MODEL_PROVIDER",
    "OPENCODE_MODEL",
    "OPENCODE_API_KEY",
    "CUSTOM_BASE_URL",
    "HELPER_MODEL",
    "THINKING_EFFORT",
    "HILBERT_GUEST_MODEL",
  ]) {
    assert.throws(
      () => gate.envProof(f.home, f.core, f.poll, f.coreDisk, { ...f.pollDisk, [key]: "x" }),
      /poll\.env: forbidden model/u,
      key,
    );
    assert.throws(
      () => gate.envProof(f.home, f.core, { ...f.poll, [key]: "x" }, f.coreDisk, f.pollDisk),
      /poll: forbidden model/u,
      key,
    );
  }
  // Live processes must match their own environment file, not the other half.
  assert.throws(
    () => gate.envProof(f.home, f.core, { ...f.poll, TELEGRAM_BOT_TOKEN: "1:stale" }, f.coreDisk, f.pollDisk),
    /live environment differs from poll\.env/u,
  );
  assert.throws(
    () => gate.envProof(f.home, { ...f.core, OPENCODE_MODEL: "stale" }, f.poll, f.coreDisk, f.pollDisk),
    /live environment differs from hilbert\.env/u,
  );
  assert.throws(
    () => gate.envProof(f.home, { ...f.core, MODEL_PROVIDER: "evil" }, f.poll, { ...f.coreDisk, MODEL_PROVIDER: "evil" }, f.pollDisk),
    /invalid MODEL_PROVIDER/u,
  );
});

void test("split probeCoreModelConfig verifies the loopback route contract and secret-free config", async (t) => {
  const f = splitEnvironment(t);
  const owner = gate.envProof(f.home, f.core, f.poll, f.coreDisk, f.pollDisk);
  let seenUrl = "";
  let seenInit: RequestInit | undefined;
  const config: CoreModelConfig = {
    provider: "opencode",
    providerLabel: "opencode",
    providerIsValid: true,
    model: "deepseek-v4.1-flash",
    line: "OpenCode · deepseek-v4.1-flash",
    contextWindow: 131072,
    availableProviders: [{ id: "opencode", hasKey: true }],
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    seenUrl = String(input);
    seenInit = init;
    return Response.json({ ok: true, config });
  };
  const result = await gate.probeCoreModelConfig(process.cwd(), f.core, owner, fetchImpl);
  assert.equal(result.provider, "opencode");
  assert.match(seenUrl, /\/eve\/v1\/telegram\/model-config$/u);
  assert.equal(seenInit?.method, "POST");
  assert.equal(
    new Headers(seenInit?.headers).get("x-telegram-bot-api-secret-token"),
    "hub-secret",
  );
  assert.deepEqual(JSON.parse(String(seenInit?.body)), { action: "get" });

  // Drifting provider/model/line or leaked key fields fails closed.
  const variants: CoreModelConfig[] = [
    { ...config, provider: "openrouter" },
    { ...config, model: "stale-model" },
    { ...config, line: "Ollama · deepseek-v4-pro" },
    { ...config, providerIsValid: false },
    { ...config, apiKey: "sk-secret" } as CoreModelConfig,
  ];
  for (const bad of variants)
    await assert.rejects(
      () =>
        gate.probeCoreModelConfig(
          process.cwd(),
          f.core,
          owner,
          async () => Response.json({ ok: true, config: bad }),
        ),
      /model-config/u,
    );
});

void test("split hub poller proof checks /new and model config against owner", (t) => {
  const f = splitEnvironment(t);
  const owner = gate.envProof(f.home, f.core, f.poll, f.coreDisk, f.pollDisk);
  const config = {
    provider: "opencode",
    providerLabel: "opencode",
    providerIsValid: true,
    model: "deepseek-v4.1-flash",
  };
  gate.pollerProof("Модель: OpenCode · deepseek-v4.1-flash", config, owner);
  assert.throws(
    () => gate.pollerProof("Модель: Ollama · deepseek-v4-pro", config, owner),
    /\/new/u,
  );
  assert.throws(
    () => gate.pollerProof("Модель: OpenCode · deepseek-v4.1-flash", { ...config, provider: "ollama" }, owner),
    /\/model/u,
  );
});

void test("split runtime root is projects/hilbert-runtime/current; unified keeps release root", (t) => {
  const f = splitEnvironment(t);
  assert.equal(
    gate.runtimeRoot(f.home, f.core, f.poll),
    join(f.home, "projects/hilbert-runtime/current"),
  );
  assert.equal(
    gate.runtimeRoot(f.home, f.core, { ...f.poll, IVA_ENV_FILE: f.core.IVA_ENV_FILE }),
    join(f.home, "projects/hilbert-runtime"),
  );
});

void test("split envProof requires HILBERT_HUB_MODE=1 on core and poll and in probeHubPoller", (t) => {
  const f = splitEnvironment(t);
  const owner = gate.envProof(f.home, f.core, f.poll, f.coreDisk, f.pollDisk);
  const { HILBERT_HUB_MODE: _coreHub, ...coreNoHub } = f.core;
  const { HILBERT_HUB_MODE: _pollHub, ...pollNoHub } = f.poll;
  for (const bad of [coreNoHub, { ...f.core, HILBERT_HUB_MODE: "0" }, { ...f.core, HILBERT_HUB_MODE: "" }])
    assert.throws(
      () => gate.envProof(f.home, bad, f.poll, f.coreDisk, f.pollDisk),
      /HILBERT_HUB_MODE drift/u,
    );
  for (const bad of [pollNoHub, { ...f.poll, HILBERT_HUB_MODE: "0" }, { ...f.poll, HILBERT_HUB_MODE: "" }])
    assert.throws(
      () => gate.envProof(f.home, f.core, bad, f.coreDisk, f.pollDisk),
      /HILBERT_HUB_MODE drift/u,
    );
  for (const bad of [pollNoHub, { ...f.poll, HILBERT_HUB_MODE: "0" }])
    assert.throws(
      () => gate.probeHubPoller(process.cwd(), bad as Fields, owner),
      /HILBERT_HUB_MODE drift/u,
    );
});

void test("split envProof enforces hub provider allowlist and does not require LOCAL_ASR_URL", (t) => {
  const f = splitEnvironment(t, {
    provider: "openrouter",
    model: "openai/gpt-5.1",
    transport: "openai-compatible",
  });
  assert.equal(Object.hasOwn(f.core, "LOCAL_ASR_URL"), false);
  assert.equal(gate.envProof(f.home, f.core, f.poll, f.coreDisk, f.pollDisk).provider, "openrouter");
  for (const provider of ["ollama", "codex", "claude", "antigravity"])
    assert.throws(
      () =>
        gate.envProof(
          f.home,
          f.core,
          f.poll,
          { ...f.coreDisk, MODEL_PROVIDER: provider },
          f.pollDisk,
        ),
      /invalid MODEL_PROVIDER/u,
      provider,
    );
});

void test("unified envProof still requires LOCAL_ASR_URL", (t) => {
  const { home, core, poll, disk } = environment(t);
  const { LOCAL_ASR_URL: _asr, ...coreNoAsr } = core;
  assert.throws(
    () => gate.envProof(home, coreNoAsr, poll, disk),
    /LOCAL_ASR_URL drift/u,
  );
});
