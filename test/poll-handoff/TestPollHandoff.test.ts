import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  existsSync,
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

import { issueOwnershipGrant, revokeOwnershipGrant } from "../../ops/hilbert/poll-fence/grant.ts";
import { loadDurableInbox } from "../../ops/hilbert/poll-fence/durable-inbox.ts";
import { parseConflictLatch } from "../../ops/hilbert/poll-fence/latch.ts";
import { readPendingSends } from "../../ops/hilbert/poll-fence/pending-sends.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const CHILD = join(import.meta.dirname, "fixtures/poll-child.ts");
const TOKEN = "74002:test-token";
const CORE_BEARER = "core-bearer-secret";

type CallRecord = {
  kind: "telegram" | "core";
  method?: string;
  httpMethod?: string;
  pathname?: string;
  body?: Record<string, unknown> | null;
  authorization?: string | null;
  hasConnectionClose?: boolean;
  signalPresent?: boolean;
};

type ChildExit = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

type Fixture = {
  root: string;
  dataDir: string;
  grantFile: string;
  scenarioFile: string;
  callLog: string;
  lockDir: string;
  env: NodeJS.ProcessEnv;
  writeScenario(scenario: unknown): void;
  setCallLog(file: string): void;
  offsetFile(): string;
  latchFile(): string;
  durableInboxFile(): string;
  pendingSendsFile(): string;
  highWaterFile(): string;
};

async function setupFixture(
  t: TestContext,
  {
    offset = 100 as number | null,
    grant = true,
    grantGeneration = 1,
    grantBotId = "74002",
    grantHostId = "hub-test",
    hostId = "hub-test",
    fence = true,
    noDrop = "1",
    scenario = { core: { status: 200, body: { ok: true } }, defaultGetUpdates: { hang: true } },
    extraEnv = {},
  }: {
    offset?: number | null;
    grant?: boolean;
    grantGeneration?: number;
    grantBotId?: string;
    grantHostId?: string;
    hostId?: string;
    fence?: boolean;
    noDrop?: string;
    scenario?: unknown;
    extraEnv?: Record<string, string>;
  } = {},
): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), "iva-poll-handoff-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const lockDir = join(root, "guard");
  mkdirSync(dataDir, { mode: 0o700 });
  mkdirSync(lockDir, { mode: 0o700 });
  const grantFile = join(root, "grant.json");
  const scenarioFile = join(root, "scenario.json");
  const callLog = join(root, "calls.jsonl");
  writeFileSync(callLog, "", { mode: 0o600 });
  writeFileSync(scenarioFile, JSON.stringify(scenario), { mode: 0o600 });
  if (offset !== null) {
    writeFileSync(join(dataDir, "telegram-offset.json"), JSON.stringify({ offset }), {
      mode: 0o600,
    });
  }
  if (grant) {
    await issueOwnershipGrant({
      file: grantFile,
      botId: grantBotId,
      hostId: grantHostId,
      generation: grantGeneration,
    });
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    PATH: process.env.PATH,
    IVA_ENV_FILE: join(root, "missing.env"),
    ASSISTANT_DATA_DIR: dataDir,
    ASSISTANT_VAULT_DIR: join(dataDir, "vault"),
    ASSISTANT_HOST: "http://127.0.0.1:8723",
    ASSISTANT_BEARER: CORE_BEARER,
    TELEGRAM_BOT_TOKEN: TOKEN,
    TELEGRAM_WEBHOOK_SECRET_TOKEN: "test-webhook-secret",
    TELEGRAM_BOT_USERNAME: "hilbert_test_bot",
    TELEGRAM_ALLOWED_USER_IDS: "42",
    OWNER_USER_ID: "42",
    TELEGRAM_POLL_SETTLE_MS: "0",
    TELEGRAM_COLLECT_QUIET_MS: "10000",
    AGENT_LANGUAGE: "en",
    TELEGRAM_MIGRATION_NO_DROP: noDrop,
    HILBERT_POLL_FENCE: fence ? "1" : "0",
    HILBERT_HOST_ID: hostId,
    HILBERT_POLL_GRANT_FILE: grantFile,
    POLL_TEST_SCENARIO_FILE: scenarioFile,
    POLL_TEST_CALL_LOG: callLog,
    POLL_TEST_LOCK_DIR: lockDir,
    POLL_TEST_LOCK_IDENTITY: `test-${process.pid}-${Math.random().toString(16).slice(2)}`,
    ...extraEnv,
  };
  return {
    root,
    dataDir,
    grantFile,
    scenarioFile,
    callLog,
    lockDir,
    env,
    writeScenario(next) {
      writeFileSync(scenarioFile, JSON.stringify(next), { mode: 0o600 });
    },
    setCallLog(file) {
      writeFileSync(file, "", { mode: 0o600 });
      env.POLL_TEST_CALL_LOG = file;
      this.callLog = file;
    },
    offsetFile: () => join(dataDir, "telegram-offset.json"),
    latchFile: () => join(dataDir, "telegram-poll-conflict-latch.json"),
    durableInboxFile: () => join(dataDir, "telegram-poll-inbox.json"),
    pendingSendsFile: () => join(dataDir, "telegram-poll-pending-sends.json"),
    highWaterFile: () => join(dataDir, "telegram-poll-generation.json"),
  };
}

function readCalls(file: string): CallRecord[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CallRecord);
}

function telegramCalls(file: string, method?: string): CallRecord[] {
  return readCalls(file).filter(
    (call) =>
      call.kind === "telegram" &&
      (method === undefined || call.method === method),
  );
}

function spawnChild(fx: Fixture): {
  child: ChildProcessWithoutNullStreams;
  exit: Promise<ChildExit>;
} {
  const child = spawn(process.execPath, [CHILD], {
    cwd: ROOT,
    env: fx.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exit = new Promise<ChildExit>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`child did not exit in time; stdout=${stdout} stderr=${stderr}`));
    }, 20_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
  return { child, exit };
}

async function waitFor(
  predicate: () => boolean,
  message: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`timed out waiting for ${message}`);
}

function assertRedacted(exit: ChildExit, secrets: readonly string[]): void {
  const combined = `${exit.stdout}\n${exit.stderr}`;
  for (const secret of secrets) {
    assert.equal(
      combined.includes(secret),
      false,
      `output leaked secret ${secret}: ${combined}`,
    );
  }
}

void test("TestPollHandoff: missing ownership grant at startup exits 76 with durable latch and zero Telegram calls", async (t) => {
  const fx = await setupFixture(t, { grant: false });
  const { exit } = spawnChild(fx);
  const result = await exit;
  assert.equal(result.code, 76, `${result.stdout}\n${result.stderr}`);
  assert.equal(readCalls(fx.callLog).length, 0);
  const latch = parseConflictLatch(readFileSync(fx.latchFile(), "utf8"));
  assert.equal(latch.kind, "ownership");
  assert.equal(latch.bot_id, "74002");
  assert.equal(latch.host_id, "hub-test");
  assert.equal(latch.block_all, true);
  assert.equal(latch.generation, undefined);
  assert.match(latch.reason, /grant/u);
  assertRedacted(result, [TOKEN, CORE_BEARER]);
});

void test("TestPollHandoff: mid-loop grant revocation exits 76 before the next getUpdates and latches", async (t) => {
  const triggerDir = mkdtempSync(join(tmpdir(), "iva-poll-revoke-trigger-"));
  const trigger = join(triggerDir, "release");
  t.after(() => rmSync(triggerDir, { recursive: true, force: true }));
  const fx = await setupFixture(t, {
    scenario: {
      core: { status: 200, body: { ok: true } },
      getUpdates: [
        { ok: true, result: [], waitForFile: trigger },
      ],
      defaultGetUpdates: { hang: true },
    },
  });
  const { child, exit } = spawnChild(fx);
  await waitFor(
    () => telegramCalls(fx.callLog, "getUpdates").length === 1,
    "first getUpdates call",
  );
  await revokeOwnershipGrant({ file: fx.grantFile });
  writeFileSync(trigger, "go\n");
  const result = await exit;
  assert.equal(result.code, 76, `${result.stdout}\n${result.stderr}`);
  assert.equal(telegramCalls(fx.callLog, "getUpdates").length, 1);
  const latch = parseConflictLatch(readFileSync(fx.latchFile(), "utf8"));
  assert.equal(latch.kind, "ownership");
  assert.equal(latch.generation, 1);
  assert.match(latch.reason, /revoked/u);
  assertRedacted(result, [TOKEN, CORE_BEARER]);
  void child;
});

void test("TestPollHandoff: Telegram 409 immediately latches and exits 75 with zero retry, blocks restart same generation, unlocks G+1", async (t) => {
  const conflictScenario = {
    core: { status: 200, body: { ok: true } },
    getUpdates: [
      {
        ok: false,
        error_code: 409,
        description:
          "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running",
      },
    ],
    defaultGetUpdates: { hang: true },
  };
  const fx = await setupFixture(t, { scenario: conflictScenario });
  const first = await spawnChild(fx).exit;
  assert.equal(first.code, 75, `${first.stdout}\n${first.stderr}`);
  const calls = readCalls(fx.callLog);
  const getUpdatesIndices = calls
    .map((call, index) => ({ call, index }))
    .filter(({ call }) => call.kind === "telegram" && call.method === "getUpdates");
  assert.equal(getUpdatesIndices.length, 1);
  const getUpdatesIndex = getUpdatesIndices[0]!.index;
  const deleteWebhookIndices = calls
    .map((call, index) => ({ call, index }))
    .filter(({ call }) => call.kind === "telegram" && call.method === "deleteWebhook");
  assert.equal(deleteWebhookIndices.length, 1);
  assert.ok(deleteWebhookIndices[0]!.index < getUpdatesIndex);
  assert.equal(
    calls.slice(getUpdatesIndex + 1).some((call) => call.method === "deleteWebhook"),
    false,
  );
  assert.equal(
    calls.slice(getUpdatesIndex + 1).some((call) => call.method === "getUpdates"),
    false,
  );
  assert.equal(
    calls.slice(getUpdatesIndex + 1).some((call) => call.method === "sendMessage"),
    true,
    "conflict alert should be emitted",
  );
  const latch = parseConflictLatch(readFileSync(fx.latchFile(), "utf8"));
  assert.equal(latch.kind, "conflict");
  assert.equal(latch.bot_id, "74002");
  assert.equal(latch.host_id, "hub-test");
  assert.equal(latch.generation, 1);
  assert.ok(Number.isFinite(Date.parse(latch.latched_at)));
  assert.match(latch.reason, /Conflict|409/u);
  assert.equal(statMode(fx.latchFile()), 0o600);
  assertRedacted(first, [TOKEN, CORE_BEARER]);

  // Same generation restart is refused with exit 75 before any Telegram call.
  const secondLog = join(fx.root, "calls-restart.jsonl");
  fx.setCallLog(secondLog);
  const second = await spawnChild(fx).exit;
  assert.equal(second.code, 75, `${second.stdout}\n${second.stderr}`);
  assert.equal(readCalls(fx.callLog).length, 0);
  assertRedacted(second, [TOKEN, CORE_BEARER]);

  // Issuing generation G+1 unblocks and acknowledges the prior latch.
  await issueOwnershipGrant({
    file: fx.grantFile,
    botId: "74002",
    hostId: "hub-test",
    generation: 2,
  });
  fx.setCallLog(join(fx.root, "calls-gen2.jsonl"));
  fx.writeScenario({
    core: { status: 200, body: { ok: true } },
    defaultGetUpdates: { hang: true },
  });
  const { child, exit } = spawnChild(fx);
  await waitFor(
    () => telegramCalls(fx.callLog, "getUpdates").length === 1,
    "generation 2 getUpdates",
  );
  const getUpdates = telegramCalls(fx.callLog, "getUpdates")[0]!;
  assert.equal((getUpdates.body as { offset?: number }).offset, 100);
  assert.equal((getUpdates.body as { timeout?: number }).timeout, 25);
  assert.equal(getUpdates.hasConnectionClose, true);
  assert.equal(getUpdates.signalPresent, true);
  const deleteWebhook = telegramCalls(fx.callLog, "deleteWebhook")[0]!;
  assert.equal(
    (deleteWebhook.body as { drop_pending_updates?: boolean })
      .drop_pending_updates,
    false,
  );
  const health = readCalls(fx.callLog).filter((call) => call.kind === "core");
  assert.deepEqual(health, [
    {
      kind: "core",
      method: "GET",
      pathname: "/eve/v1/health",
      authorization: `Bearer ${CORE_BEARER}`,
      signalPresent: true,
      ts: health[0]?.ts,
    },
  ]);
  child.kill("SIGTERM");
  const third = await exit;
  assert.equal(third.code, 0, `${third.stdout}\n${third.stderr}`);
  assert.equal(telegramCalls(fx.callLog, "getUpdates").length, 1);
  const superseded = parseConflictLatch(readFileSync(fx.latchFile(), "utf8"));
  assert.ok(superseded.acknowledged_at);
  assert.equal(superseded.acknowledged_generation, 2);
  assert.equal(
    (JSON.parse(readFileSync(fx.highWaterFile(), "utf8")) as { generation: number })
      .generation,
    2,
  );
  assert.ok(existsSync(join(fx.lockDir, "resolved.marker")));
});

void test("TestPollHandoff: core readiness gate fails closed before any Telegram call", async (t) => {
  const fx = await setupFixture(t, {
    scenario: {
      core: { status: 503, body: { ok: false } },
      defaultGetUpdates: { hang: true },
    },
  });
  const result = await spawnChild(fx).exit;
  assert.notEqual(result.code, 0);
  const calls = readCalls(fx.callLog);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.kind, "core");
  assert.equal(calls[0]!.method, "GET");
  assert.equal(calls[0]!.pathname, "/eve/v1/health");
  assert.equal(calls[0]!.authorization, `Bearer ${CORE_BEARER}`);
  assert.equal(telegramCalls(fx.callLog).length, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /core readiness failed/u);
  assert.match(`${result.stdout}\n${result.stderr}`, /HTTP 503/u);
  assertRedacted(result, [TOKEN, CORE_BEARER]);
});

void test("TestPollHandoff: TELEGRAM_MIGRATION_NO_DROP=1 refuses offset -1, drop_pending_updates and missing offset", async (t) => {
  const fx = await setupFixture(t, { offset: null, noDrop: "1" });
  const result = await spawnChild(fx).exit;
  assert.notEqual(result.code, 0);
  assert.equal(readCalls(fx.callLog).length, 0);
  assert.match(
    `${result.stdout}\n${result.stderr}`,
    /TELEGRAM_MIGRATION_NO_DROP=1 requires a migrated telegram-offset\.json/u,
  );
  assertRedacted(result, [TOKEN, CORE_BEARER]);

  const fenceOnly = await setupFixture(t, { offset: null, noDrop: "" });
  const second = await spawnChild(fenceOnly).exit;
  assert.notEqual(second.code, 0);
  assert.equal(readCalls(fenceOnly.callLog).length, 0);
  assert.match(
    `${second.stdout}\n${second.stderr}`,
    /HILBERT_POLL_FENCE=1 requires a migrated telegram-offset\.json/u,
  );
});

void test("TestPollHandoff: graceful SIGTERM freeze/drain persists inbox before offset, drains handlers, records pending sends, exits 0", async (t) => {
  const update = (updateId: number, text: string) => ({
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1,
      chat: { id: 1, type: "private" },
      from: { id: 42, is_bot: false, first_name: "Owner" },
      text,
    },
  });
  const fx = await setupFixture(t, {
    scenario: {
      core: { status: 200, body: { ok: true } },
      getUpdates: [
        { ok: true, result: [update(101, "first"), update(102, "second")] },
      ],
      defaultGetUpdates: { hang: true },
    },
  });
  const { child, exit } = spawnChild(fx);
  await waitFor(
    () => telegramCalls(fx.callLog, "getUpdates").length === 2,
    "second getUpdates after first batch",
  );
  assert.deepEqual(
    JSON.parse(readFileSync(fx.offsetFile(), "utf8")),
    { offset: 103 },
  );
  const inbox = await loadDurableInbox(fx.durableInboxFile());
  assert.equal(inbox.entries["74002:101"]?.status, "dispatched");
  assert.equal(inbox.entries["74002:102"]?.status, "dispatched");
  assert.equal(
    (inbox.entries["74002:101"]?.update as { message?: { text?: string } })
      .message?.text,
    "first",
  );
  assert.equal(statMode(fx.durableInboxFile()), 0o600);
  const admitted = JSON.parse(
    readFileSync(join(fx.dataDir, "telegram-inbox.json"), "utf8"),
  ) as { queues: Record<string, unknown[]> };
  const admittedIds = Object.values(admitted.queues)
    .flat()
    .map((item) => (item as { updateId?: number }).updateId);
  assert.deepEqual(admittedIds.sort((a, b) => a - b), [101, 102]);

  child.kill("SIGTERM");
  const result = await exit;
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(telegramCalls(fx.callLog, "getUpdates").length, 2);
  assert.deepEqual(
    JSON.parse(readFileSync(fx.offsetFile(), "utf8")),
    { offset: 103 },
  );
  const sends = await readPendingSends(fx.pendingSendsFile());
  assert.deepEqual(sends.sends, []);
  assert.equal(statMode(fx.pendingSendsFile()), 0o600);
  assert.ok(existsSync(join(fx.lockDir, "resolved.marker")));
  assert.match(result.stdout, /freeze drain complete/u);
  assertRedacted(result, [TOKEN, CORE_BEARER]);
});

void test("TestPollHandoff: SIGUSR1 freeze signal also drains and exits 0", async (t) => {
  const fx = await setupFixture(t, {
    scenario: {
      core: { status: 200, body: { ok: true } },
      defaultGetUpdates: { hang: true },
    },
  });
  const { child, exit } = spawnChild(fx);
  await waitFor(
    () => telegramCalls(fx.callLog, "getUpdates").length === 1,
    "pending getUpdates",
  );
  child.kill("SIGUSR1");
  const result = await exit;
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(telegramCalls(fx.callLog, "getUpdates").length, 1);
  assert.ok(existsSync(fx.pendingSendsFile()));
  assert.ok(existsSync(join(fx.lockDir, "resolved.marker")));
});

function statMode(file: string): number {
  return statSync(file).mode & 0o777;
}
