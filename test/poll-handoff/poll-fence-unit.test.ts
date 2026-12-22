import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import {
  GRANT_FILE_MODE,
  assertGrantMatches,
  issueOwnershipGrant,
  parseOwnershipGrant,
  persistHighWaterGeneration,
  readGrantFileStatus,
  readHighWaterGeneration,
  resolveBotIdFromToken,
  resolveHostId,
  revokeOwnershipGrant,
} from "../../ops/hilbert/poll-fence/grant.ts";
import {
  acknowledgeSupersededLatch,
  assertNoBlockingLatch,
  isTelegramConflictPayload,
  readConflictLatch,
  writeConflictLatch,
} from "../../ops/hilbert/poll-fence/latch.ts";
import {
  commitBatchToDurableInbox,
  loadDurableInbox,
  markDurableInboxEntry,
  verifyDurableOffsetContinuity,
} from "../../ops/hilbert/poll-fence/durable-inbox.ts";
import { processFencedPollBatch } from "../../scripts/poller/fenced-batch.ts";
import { saveOffset } from "../../scripts/poller/offset.ts";
import {
  FENCED_IDLE_POLL_SECONDS,
  FENCED_POLL_HTTP_TIMEOUT_MS,
  assertPrimaryPollOwnership,
  pollConflictLatchFile,
  pollGenerationFile,
  recordTelegramConflictLatch,
} from "../../scripts/poller/poll-fence-runtime.ts";
import {
  TelegramSendJournal,
  readPendingSends,
} from "../../ops/hilbert/poll-fence/pending-sends.ts";
import {
  probeCoreReadiness,
  CoreReadinessError,
} from "../../ops/hilbert/poll-fence/readiness.ts";
import {
  verifySourceQuiescence,
  verifyTelegramBotIdentity,
} from "../../ops/hilbert/poll-fence/preflight.ts";
import { PollFenceFailure } from "../../ops/hilbert/poll-fence/errors.ts";
import { setTelegramSendJournal, tg } from "../../scripts/poller/transport.ts";
import { readProcessStartIdentity } from "../../scripts/poller/process-lock.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const CLI = join(ROOT, "ops/hilbert/poll-fence/cli.ts");

async function tempDir(t: TestContext, prefix = "iva-poll-fence-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function messageUpdate(updateId: number, text = "hello") {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1,
      chat: { id: 1, type: "private" },
      from: { id: 42, is_bot: false, first_name: "Owner" },
      text,
    },
  };
}

void test("ownership grant schema, atomic issue/revoke, symlink and mode checks", async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, "grant.json");
  const grant = await issueOwnershipGrant({
    file,
    botId: "74002",
    hostId: "hub-test",
    generation: 3,
    issuedAt: "2026-12-22T00:00:00.000Z",
  });
  assert.deepEqual(grant, {
    version: 1,
    bot_id: "74002",
    host_id: "hub-test",
    generation: 3,
    issued_at: "2026-12-22T00:00:00.000Z",
  });
  assert.equal((await stat(file)).mode & 0o777, GRANT_FILE_MODE);
  assert.equal((await lstat(file)).isSymbolicLink(), false);
  assert.deepEqual(await readGrantFileStatus(file), { status: "valid", grant });
  assert.deepEqual(parseOwnershipGrant(await readFile(file, "utf8")), grant);

  // Optional bot_return_id survives the strict schema.
  const withReturn = await issueOwnershipGrant({
    file,
    botId: "74002",
    hostId: "hub-test",
    generation: 4,
    botReturnId: "return-1",
  });
  assert.equal(withReturn.bot_return_id, "return-1");
  assert.equal((await readGrantFileStatus(file)).status, "valid");

  // Invalid schema shapes fail closed.
  for (const invalid of [
    { ...grant, version: 2 },
    { ...grant, bot_id: "abc" },
    { ...grant, generation: 0 },
    { ...grant, issued_at: "not-a-date" },
    { ...grant, extra: true },
  ]) {
    await writeFile(file, JSON.stringify(invalid), { mode: 0o600 });
    const status = await readGrantFileStatus(file);
    assert.equal(status.status, "invalid", JSON.stringify(invalid));
  }

  // Mode and symlink are rejected.
  await issueOwnershipGrant({
    file,
    botId: "74002",
    hostId: "hub-test",
    generation: 5,
  });
  await chmod(file, 0o644);
  assert.deepEqual(await readGrantFileStatus(file), {
    status: "invalid",
    reason: "bad_mode",
  });
  await chmod(file, 0o600);
  const link = join(dir, "grant-link.json");
  await symlink(file, link);
  assert.deepEqual(await readGrantFileStatus(link), {
    status: "invalid",
    reason: "symlink",
  });

  // Revocation writes an atomic private marker that verifies as revoked.
  const revoked = await revokeOwnershipGrant({
    file,
    revokedAt: "2026-12-22T01:00:00.000Z",
  });
  assert.equal(revoked.bot_id, "74002");
  assert.equal(revoked.generation, 5);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const status = await readGrantFileStatus(file);
  assert.equal(status.status, "revoked");
  await rm(file);
  assert.equal((await readGrantFileStatus(file)).status, "missing");
});

void test("host id resolution, bot token id, generation high-water and mismatch checks", async (t) => {
  const dir = await tempDir(t);
  const hostFile = join(dir, "host-id");
  await writeFile(hostFile, "hub-pinned\n", { mode: 0o600 });
  assert.equal(await resolveHostId({ HILBERT_HOST_ID: "hub-env" }), "hub-env");
  assert.equal(
    await resolveHostId({ HILBERT_HOST_ID_FILE: hostFile }),
    "hub-pinned",
  );
  await assert.rejects(
    resolveHostId({
      HILBERT_HOST_ID: "hub-env",
      HILBERT_HOST_ID_FILE: hostFile,
    }),
    /disagree/u,
  );
  await assert.rejects(resolveHostId({}), /required/u);
  assert.equal(resolveBotIdFromToken("74002:test-token"), "74002");
  assert.throws(() => resolveBotIdFromToken("missing-token"), PollFenceFailure);

  const grant = await issueOwnershipGrant({
    file: join(dir, "grant.json"),
    botId: "74002",
    hostId: "hub-test",
    generation: 2,
  });
  assert.doesNotThrow(() =>
    assertGrantMatches({
      grant,
      expectedBotId: "74002",
      expectedHostId: "hub-test",
      highWaterGeneration: 2,
    }),
  );
  assert.throws(
    () =>
      assertGrantMatches({
        grant,
        expectedBotId: "99999",
        expectedHostId: "hub-test",
      }),
    /bot_id/u,
  );
  assert.throws(
    () =>
      assertGrantMatches({
        grant,
        expectedBotId: "74002",
        expectedHostId: "other-host",
      }),
    /host_id/u,
  );
  assert.throws(
    () =>
      assertGrantMatches({
        grant,
        expectedBotId: "74002",
        expectedHostId: "hub-test",
        highWaterGeneration: 3,
      }),
    /high-water/u,
  );

  const highWater = join(dir, "generation.json");
  assert.equal(await readHighWaterGeneration(highWater), 0);
  assert.equal(await persistHighWaterGeneration(highWater, 4), 4);
  assert.equal((await stat(highWater)).mode & 0o777, 0o600);
  assert.equal(await persistHighWaterGeneration(highWater, 2), 4);
  assert.equal(await readHighWaterGeneration(highWater), 4);
  await writeFile(highWater, '{"schema":"wrong","generation":4}', {
    mode: 0o600,
  });
  await assert.rejects(readHighWaterGeneration(highWater), /invalid/u);
});

void test("runtime ownership guard latches mismatch/regression and enforces monotone generation", async (t) => {
  const dir = await tempDir(t);
  const env = {
    HILBERT_POLL_FENCE: "1",
    HILBERT_HOST_ID: "hub-test",
    HILBERT_POLL_GRANT_FILE: join(dir, "grant.json"),
  };
  const file = env.HILBERT_POLL_GRANT_FILE;
  await issueOwnershipGrant({
    file,
    botId: "74002",
    hostId: "hub-test",
    generation: 2,
  });
  const lines: unknown[][] = [];
  const first = await assertPrimaryPollOwnership({
    botToken: "74002:test-token",
    dataDir: dir,
    env,
    logImpl: (...args: unknown[]) => lines.push(args),
  });
  assert.equal(first?.generation, 2);
  assert.equal(await readHighWaterGeneration(pollGenerationFile(dir)), 2);

  // Generation regression is rejected and latches ownership conflict.
  await issueOwnershipGrant({
    file,
    botId: "74002",
    hostId: "hub-test",
    generation: 1,
  });
  await assert.rejects(
    assertPrimaryPollOwnership({
      botToken: "74002:test-token",
      dataDir: dir,
      env,
      logImpl: (...args: unknown[]) => lines.push(args),
    }),
    (error: unknown) =>
      error instanceof PollFenceFailure &&
      error.exitCode === 76 &&
      error.code === "ownership_generation_regression",
  );
  const latch = await readConflictLatch(pollConflictLatchFile(dir));
  assert.equal(latch?.kind, "ownership");
  assert.equal(latch?.generation, 2);
  assert.equal(latch?.bot_id, "74002");
  assert.equal(latch?.host_id, "hub-test");
  assert.ok(String(latch?.reason).includes("high-water"));
  assert.equal(lines.length, 1);

  // Host mismatch is rejected even at a higher generation.
  await issueOwnershipGrant({
    file,
    botId: "74002",
    hostId: "other-host",
    generation: 3,
  });
  await assert.rejects(
    assertPrimaryPollOwnership({
      botToken: "74002:test-token",
      dataDir: dir,
      env,
      logImpl: () => {},
    }),
    (error: unknown) =>
      error instanceof PollFenceFailure &&
      error.exitCode === 76 &&
      error.code === "ownership_host_mismatch",
  );

  // Missing grant path is rejected.
  await assert.rejects(
    assertPrimaryPollOwnership({
      botToken: "74002:test-token",
      dataDir: dir,
      env: { HILBERT_POLL_FENCE: "1", HILBERT_HOST_ID: "hub-test" },
      logImpl: () => {},
    }),
    (error: unknown) =>
      error instanceof PollFenceFailure &&
      error.exitCode === 76 &&
      error.code === "grant_path_missing",
  );

  // Non-fenced legacy mode performs no grant I/O.
  assert.equal(
    await assertPrimaryPollOwnership({
      botToken: undefined,
      dataDir: dir,
      env: {},
    }),
    null,
  );
});

void test("conflict latch blocks same generation, accepts higher generation, and sanitizes reasons", async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, "latch.json");
  const latch = await writeConflictLatch(file, {
    bot_id: "74002",
    host_id: "hub-test",
    generation: 2,
    reason: "Conflict on token 74002:secret-token-value 409",
    kind: "conflict",
  });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.doesNotMatch(latch.reason, /secret-token-value/u);

  await assert.rejects(
    assertNoBlockingLatch({ file, generation: 2 }),
    (error: unknown) =>
      error instanceof PollFenceFailure && error.exitCode === 75,
  );
  await assert.rejects(
    assertNoBlockingLatch({ file, generation: 1 }),
    (error: unknown) =>
      error instanceof PollFenceFailure && error.exitCode === 75,
  );
  assert.equal(await assertNoBlockingLatch({ file, generation: 3 }), null);
});

void test("unknown generation blocks all grants until explicitly cleared; invalid identity is rejected", async (t) => {
  const dir = await tempDir(t);
  const file = pollConflictLatchFile(dir);
  const input = {
    bot_id: "74002",
    host_id: "hub-test",
    kind: "conflict" as const,
    reason: "emergency",
  };
  for (const invalid of [{ bot_id: "bad" }, { host_id: "" }]) {
    await assert.rejects(writeConflictLatch(file, { ...input, ...invalid }), {
      code: "latch_invalid",
    });
    assert.equal(await readConflictLatch(file), null);
  }
  for (const generation of [undefined, 0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    const latch = await writeConflictLatch(file, { ...input, generation });
    assert.equal(latch.block_all, true);
    assert.equal(latch.generation, undefined);
    await acknowledgeSupersededLatch({ file, generation: 2 });
    await writeConflictLatch(file, { ...input, kind: "ownership", generation: 2 });
    assert.deepEqual(await readConflictLatch(file), latch);
    for (const requested of [2, 3, Number.MAX_SAFE_INTEGER]) {
      await assert.rejects(assertNoBlockingLatch({ file, generation: requested }), {
        code: "latch_conflict",
        exitCode: 75,
      });
    }
    await rm(file);
  }
});

void test("Telegram conflict without a verified poll context cannot assume a generation", async (t) => {
  const dataDir = await tempDir(t);
  const original = process.env;
  process.env = { ...original, HILBERT_HOST_ID: "hub-test" };
  delete process.env.HILBERT_HOST_ID_FILE;
  t.after(() => { process.env = original; });
  await persistHighWaterGeneration(pollGenerationFile(dataDir), 2);
  const latch = await recordTelegramConflictLatch({
    dataDir,
    context: null,
    botToken: "74002:test-token",
    reason: "Conflict",
  });
  assert.equal(latch.block_all, true);
  await assert.rejects(
    assertNoBlockingLatch({ file: pollConflictLatchFile(dataDir), generation: 3 }),
    { code: "latch_conflict", exitCode: 75 },
  );
});

void test("unreadable high-water latches ownership even after a higher grant is installed", async (t) => {
  const dataDir = await tempDir(t);
  const env = {
    HILBERT_POLL_FENCE: "1",
    HILBERT_HOST_ID: "hub-test",
    HILBERT_POLL_GRANT_FILE: join(dataDir, "grant.json"),
  };
  const startup = () => assertPrimaryPollOwnership({ dataDir, env, botToken: "74002:test-token" });
  await writeFile(pollGenerationFile(dataDir), "{}", { mode: 0o600 });
  await assert.rejects(startup(), { code: "generation_state_invalid" });
  assert.equal((await readConflictLatch(pollConflictLatchFile(dataDir)))?.block_all, true);
  await rm(pollGenerationFile(dataDir));
  await issueOwnershipGrant({
    file: env.HILBERT_POLL_GRANT_FILE,
    botId: "74002",
    hostId: "hub-test",
    generation: 8,
  });
  await assert.rejects(startup(), { code: "latch_ownership", exitCode: 76 });
});

void test("only numeric 409 or Telegram's explicit getUpdates conflict triggers the latch", () => {
  for (const key of ["error_code", "status", "statusCode"]) {
    assert.equal(isTelegramConflictPayload({ [key]: 409 }), true);
    assert.equal(isTelegramConflictPayload({ [key]: "409" }), false);
  }
  for (const key of ["description", "message", "reason"]) {
    assert.equal(isTelegramConflictPayload({
      [key]: "Conflict: terminated by other getUpdates request",
    }), true);
    for (const text of [
      "429 Too Many Requests: retry after 409",
      "merge conflict in caption",
      "prefix Conflict: terminated by other getUpdates request",
      "webhook",
    ]) {
      assert.equal(isTelegramConflictPayload({ error_code: 429, [key]: text }), false);
    }
  }
});

void test("core readiness probe requires authenticated loopback ok:true", async () => {
  const calls: Array<{ url: string; auth: string | null }> = [];
  const fetchMock = (async (input: URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({ url: String(input), auth: headers.get("authorization") });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  assert.deepEqual(
    await probeCoreReadiness({
      host: "http://127.0.0.1:8723",
      env: { ASSISTANT_BEARER: "core-secret-token" },
      fetchImpl: fetchMock,
    }),
    { ok: true, status: 200 },
  );
  assert.deepEqual(calls, [
    {
      url: "http://127.0.0.1:8723/eve/v1/health",
      auth: "Bearer core-secret-token",
    },
  ]);

  await assert.rejects(
    probeCoreReadiness({
      host: "http://127.0.0.1:8723",
      env: { ASSISTANT_BEARER: "core-secret-token" },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: false }), {
          status: 503,
        })) as unknown as typeof fetch,
    }),
    /HTTP 503/u,
  );
  await assert.rejects(
    probeCoreReadiness({
      host: "http://example.com:8723",
      env: { ASSISTANT_BEARER: "core-secret-token" },
      fetchImpl: fetchMock,
    }),
    /loopback/u,
  );
  await assert.rejects(
    probeCoreReadiness({
      host: "http://127.0.0.1:8723",
      env: {},
      fetchImpl: fetchMock,
    }),
    CoreReadinessError,
  );
  await assert.rejects(
    probeCoreReadiness({
      host: "http://127.0.0.1:8723",
      env: { ASSISTANT_BEARER: "core-secret-token" },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: false }), {
          status: 200,
        })) as unknown as typeof fetch,
    }),
    /ok:true/u,
  );
});

void test("TestPollHandoff: crash after receipt before inbox commit preserves offset and replays once", async (t) => {
  const dir = await tempDir(t);
  const inboxFile = join(dir, "telegram-poll-inbox.json");
  const offsetFile = join(dir, "telegram-offset.json");
  await writeFile(offsetFile, JSON.stringify({ offset: 100 }), { mode: 0o600 });
  const items = [{ update: messageUpdate(101) }];
  let handled = 0;
  const processUpdate = async () => {
    handled += 1;
    return { ingressBlocked: false };
  };

  await assert.rejects(
    processFencedPollBatch({
      botId: "74002",
      items,
      offset: 100,
      inboxFile,
      saveOffsetImpl: (next) => saveOffset(next, { file: offsetFile }),
      processUpdate,
      hooks: {
        afterReceipt: () => {
          throw new Error("crash after getUpdates receipt");
        },
      },
    }),
    /crash after getUpdates receipt/u,
  );
  assert.equal(handled, 0);
  assert.equal(JSON.parse(await readFile(offsetFile, "utf8")).offset, 100);
  assert.deepEqual(Object.keys((await loadDurableInbox(inboxFile)).entries), []);

  const recovered = await processFencedPollBatch({
    botId: "74002",
    items,
    offset: 100,
    inboxFile,
    saveOffsetImpl: (next) => saveOffset(next, { file: offsetFile }),
    processUpdate,
  });
  assert.equal(recovered.offset, 102);
  assert.equal(recovered.processed, 1);
  assert.equal(handled, 1);
  assert.equal(JSON.parse(await readFile(offsetFile, "utf8")).offset, 102);
  assert.equal((await loadDurableInbox(inboxFile)).entries["74002:101"]?.status, "dispatched");
  assert.equal((await stat(inboxFile)).mode & 0o777, 0o600);
});

void test("TestPollHandoff: crash after inbox commit before offset advance replays without duplicate side effects", async (t) => {
  const dir = await tempDir(t);
  const inboxFile = join(dir, "telegram-poll-inbox.json");
  const offsetFile = join(dir, "telegram-offset.json");
  await writeFile(offsetFile, JSON.stringify({ offset: 100 }), { mode: 0o600 });
  const items = [{ update: messageUpdate(101) }];
  let handled = 0;
  const processUpdate = async () => {
    handled += 1;
    return { ingressBlocked: false };
  };
  await assert.rejects(
    processFencedPollBatch({
      botId: "74002",
      items,
      offset: 100,
      inboxFile,
      saveOffsetImpl: (next) => saveOffset(next, { file: offsetFile }),
      processUpdate,
      hooks: {
        afterInboxCommit: () => {
          throw new Error("crash after inbox commit");
        },
      },
    }),
    /crash after inbox commit/u,
  );
  assert.equal(handled, 0);
  assert.equal(JSON.parse(await readFile(offsetFile, "utf8")).offset, 100);
  const committed = await loadDurableInbox(inboxFile);
  assert.equal(committed.entries["74002:101"]?.status, "ingested");
  assert.equal(
    (committed.entries["74002:101"]?.update as { update_id: number }).update_id,
    101,
  );

  const replayed = await processFencedPollBatch({
    botId: "74002",
    items,
    offset: 100,
    inboxFile,
    saveOffsetImpl: (next) => saveOffset(next, { file: offsetFile }),
    processUpdate,
  });
  assert.equal(replayed.offset, 102);
  assert.equal(replayed.added, 0);
  assert.equal(replayed.duplicates, 1);
  assert.equal(handled, 1);
  assert.equal(JSON.parse(await readFile(offsetFile, "utf8")).offset, 102);
  assert.equal((await loadDurableInbox(inboxFile)).entries["74002:101"]?.status, "dispatched");

  // A second replay after dispatch advances nothing and triggers no handler.
  const again = await processFencedPollBatch({
    botId: "74002",
    items,
    offset: 102,
    inboxFile,
    saveOffsetImpl: (next) => saveOffset(next, { file: offsetFile }),
    processUpdate,
  });
  assert.equal(again.offset, 102);
  assert.equal(again.processed, 0);
  assert.equal(again.duplicates, 1);
  assert.equal(handled, 1);
});

void test("TestPollHandoff: crash after offset advance before handoff recovers from durable inbox", async (t) => {
  const dir = await tempDir(t);
  const inboxFile = join(dir, "telegram-poll-inbox.json");
  const offsetFile = join(dir, "telegram-offset.json");
  await writeFile(offsetFile, JSON.stringify({ offset: 100 }), { mode: 0o600 });
  const items = [{ update: messageUpdate(101) }];
  let handled = 0;
  const processUpdate = async () => {
    handled += 1;
    return { ingressBlocked: false };
  };
  await assert.rejects(
    processFencedPollBatch({
      botId: "74002",
      items,
      offset: 100,
      inboxFile,
      saveOffsetImpl: (next) => saveOffset(next, { file: offsetFile }),
      processUpdate,
      hooks: {
        afterOffsetAdvance: () => {
          throw new Error("crash after offset advance before handoff");
        },
      },
    }),
    /crash after offset advance before handoff/u,
  );
  assert.equal(handled, 0);
  assert.equal(JSON.parse(await readFile(offsetFile, "utf8")).offset, 102);
  assert.equal((await loadDurableInbox(inboxFile)).entries["74002:101"]?.status, "ingested");

  const recovered = await processFencedPollBatch({
    botId: "74002",
    items: [],
    offset: 102,
    inboxFile,
    saveOffsetImpl: (next) => saveOffset(next, { file: offsetFile }),
    processUpdate,
  });
  assert.equal(recovered.offset, 102);
  assert.equal(recovered.processed, 1);
  assert.equal(handled, 1);
  assert.equal((await loadDurableInbox(inboxFile)).entries["74002:101"]?.status, "dispatched");
});

void test("fenced batch skips invalid updates, dedupes cross-replays and marks skipped entries", async (t) => {
  const dir = await tempDir(t);
  const inboxFile = join(dir, "telegram-poll-inbox.json");
  const offsetFile = join(dir, "telegram-offset.json");
  await writeFile(offsetFile, JSON.stringify({ offset: 10 }), { mode: 0o600 });
  const handled: number[] = [];
  const result = await processFencedPollBatch({
    botId: "74002",
    items: [
      { update: messageUpdate(11) },
      { skipped: { reason: "invalid" }, updateId: 12 },
    ],
    offset: 10,
    inboxFile,
    saveOffsetImpl: (next) => saveOffset(next, { file: offsetFile }),
    processUpdate: async (update) => {
      handled.push(update.update_id);
      return { ingressBlocked: false };
    },
  });
  assert.equal(result.offset, 13);
  assert.deepEqual(handled, [11]);
  const doc = await loadDurableInbox(inboxFile);
  assert.equal(doc.entries["74002:11"]?.status, "dispatched");
  assert.equal(doc.entries["74002:12"]?.status, "skipped");
  assert.equal(doc.entries["74002:12"]?.update, null);

  // A blocked handler keeps the entry ingested for retry and does not mark dispatched.
  await commitBatchToDurableInbox({
    file: inboxFile,
    botId: "74002",
    items: [{ update: messageUpdate(13) }],
  });
  const blocked = await processFencedPollBatch({
    botId: "74002",
    items: [],
    offset: 13,
    inboxFile,
    saveOffsetImpl: (next) => saveOffset(next, { file: offsetFile }),
    processUpdate: async () => ({ ingressBlocked: true }),
  });
  assert.equal(blocked.ingressBlocked, true);
  assert.equal((await loadDurableInbox(inboxFile)).entries["74002:13"]?.status, "ingested");
  await markDurableInboxEntry({
    file: inboxFile,
    botId: "74002",
    updateId: 13,
    status: "dispatched",
  });
  assert.equal((await loadDurableInbox(inboxFile)).entries["74002:13"]?.status, "dispatched");
});

void test("pruning preserves each bot's highest ID and pending work even above the cap", async (t) => {
  const dir = await tempDir(t);
  const inboxFile = join(dir, "inbox.json");
  const offsetFile = join(dir, "offset.json");
  await commitBatchToDurableInbox({
    file: inboxFile,
    botId: "74002",
    items: [
      { skipped: null, updateId: 101 },
      { update: messageUpdate(90) },
      { skipped: null, updateId: 99 },
    ],
  });
  await commitBatchToDurableInbox({
    file: inboxFile,
    botId: "74003",
    items: [{ skipped: null, updateId: 10 }, { skipped: null, updateId: 9 }],
    maxEntries: 1,
  });
  const doc = await loadDurableInbox(inboxFile);
  assert.deepEqual(Object.keys(doc.entries).sort(), ["74002:101", "74002:90", "74003:10"]);
  assert.deepEqual(doc.prunedThroughByBot, { "74002": 99, "74003": 9 });
  await markDurableInboxEntry({ file: inboxFile, botId: "74002", updateId: 90, status: "dispatched" });
  await saveOffset(101, { file: offsetFile });
  const behind = await verifyDurableOffsetContinuity({ inboxFile, offsetFile });
  assert.equal(behind.highestDurableUpdateId, 101);
  assert.equal(behind.ok, false);
  await saveOffset(102, { file: offsetFile });
  assert.equal((await verifyDurableOffsetContinuity({ inboxFile, offsetFile })).ok, true);
  const truncated = await loadDurableInbox(inboxFile);
  delete truncated.entries["74002:101"];
  await writeFile(inboxFile, JSON.stringify(truncated));
  assert.match((await verifyDurableOffsetContinuity({ inboxFile, offsetFile })).reason ?? "", /floor/u);
});

void test("pruning evicts lowest IDs first and replay at or below the persisted floor never dispatches", async (t) => {
  const inboxFile = join(await tempDir(t), "inbox.json");
  const botId = "74002";
  const handled: number[] = [];
  const batch = (ids: number[]) => processFencedPollBatch({
    botId,
    inboxFile,
    items: ids.map((id) => ({ update: messageUpdate(id) })),
    offset: 12,
    saveOffsetImpl: async () => assert.fail("offset must not advance"),
    processUpdate: async (update) => {
      handled.push(update.update_id);
      return {};
    },
  });
  await batch([11, 9, 5, 7]);
  assert.deepEqual(handled, [5, 7, 9, 11]);
  await commitBatchToDurableInbox({ file: inboxFile, botId, items: [], maxEntries: 2 });
  const doc = await loadDurableInbox(inboxFile);
  assert.deepEqual(Object.keys(doc.entries).sort(), ["74002:11", "74002:9"]);
  assert.equal(doc.prunedThroughByBot[botId], 7);
  const replay = await batch([5, 6, 7]);
  assert.equal(replay.duplicates, 3);
  assert.equal(replay.added, 0);
  assert.equal(replay.processed, 0);
  assert.deepEqual(handled, [5, 7, 9, 11]);
  assert.deepEqual(await loadDurableInbox(inboxFile), doc);
  const other = await commitBatchToDurableInbox({
    file: inboxFile, botId: "74003", items: [{ update: messageUpdate(7) }],
  });
  assert.deepEqual(other.added, ["74003:7"]);
});

void test("pending sends journal records pending, completed, uncertain and freeze flush", async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, "pending-sends.json");
  const journal = new TelegramSendJournal(file, {
    now: () => "2026-12-22T00:00:00.000Z",
  });
  const first = await journal.begin("sendMessage");
  assert.equal((await readPendingSends(file)).sends[0]?.status, "pending");
  await journal.complete(first);
  assert.deepEqual((await readPendingSends(file)).sends, []);

  const second = await journal.begin("editMessageText");
  await journal.uncertain(second, "network timeout token 74002:secret-token");
  const uncertain = await readPendingSends(file);
  assert.equal(uncertain.sends.length, 1);
  assert.equal(uncertain.sends[0]?.status, "uncertain");
  assert.doesNotMatch(uncertain.sends[0]?.error ?? "", /secret-token/u);

  await journal.begin("sendMessage");
  await journal.begin("sendPhoto");
  assert.equal(await journal.flushPendingAsUncertain("poll freeze drain"), 2);
  const flushed = await readPendingSends(file);
  assert.equal(flushed.sends.length, 3);
  assert.equal(flushed.sends.every((entry) => entry.status === "uncertain"), true);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

void test("transport tg wires send journal begin/complete/uncertain", async (t) => {
  const events: string[] = [];
  const fakeJournal = {
    begin: async (method: string) => {
      events.push(`begin:${method}`);
      return "id-1";
    },
    complete: async (id: string) => {
      events.push(`complete:${id}`);
    },
    uncertain: async (id: string, reason?: string) => {
      events.push(`uncertain:${id}:${reason ?? ""}`);
    },
  };
  const originalFetch = globalThis.fetch;
  t.after(() => {
    setTelegramSendJournal(null);
    globalThis.fetch = originalFetch;
  });
  setTelegramSendJournal(fakeJournal);
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ ok: true, result: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
  await tg("sendMessage", { chat_id: 1, text: "hi" });
  assert.deepEqual(events, ["begin:sendMessage", "complete:id-1"]);

  events.length = 0;
  globalThis.fetch = (async () => {
    throw new Error("socket closed");
  }) as unknown as typeof fetch;
  await assert.rejects(
    tg("sendPhoto", { chat_id: 1, photo: "p" }),
    /socket closed/u,
  );
  assert.deepEqual(events, [
    "begin:sendPhoto",
    "uncertain:id-1:socket closed",
  ]);

  events.length = 0;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ ok: true, result: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
  await tg("getUpdates", { offset: 1, timeout: 1 });
  assert.deepEqual(events, []);

  // HTTP 409 with empty or JSON body is still surfaced as a Telegram conflict.
  globalThis.fetch = (async () => new Response("", { status: 409 })) as unknown as typeof fetch;
  const rawConflict = await tg("getUpdates", { offset: 1, timeout: 1 });
  assert.equal(isTelegramConflictPayload(rawConflict), true);
  assert.equal(FENCED_IDLE_POLL_SECONDS, 25);
  assert.equal(FENCED_POLL_HTTP_TIMEOUT_MS, 35_000);
});

void test("telegram preflight verifies getMe and rejects unexpected webhook without leaking", async () => {
  const token = "74002:test-token-secret";
  const calls: string[] = [];
  const fetchOk = (async (input: RequestInfo | URL) => {
    const method = String(input).split("/").at(-1);
    calls.push(String(method));
    if (method === "getMe") {
      return new Response(
        JSON.stringify({
          ok: true,
          result: { id: 74002, is_bot: true, username: "hilbert_test_bot" },
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({ ok: true, result: { url: "" } }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  const verified = await verifyTelegramBotIdentity({
    token,
    expectedBotId: "74002",
    fetchImpl: fetchOk,
  });
  assert.deepEqual(verified, {
    ok: true,
    bot_id: "74002",
    username: "hilbert_test_bot",
    webhook_configured: false,
  });
  assert.deepEqual(calls, ["getMe", "getWebhookInfo"]);

  await assert.rejects(
    verifyTelegramBotIdentity({
      token,
      fetchImpl: (async (input: RequestInfo | URL) => {
        const method = String(input).split("/").at(-1);
        if (method === "getMe") {
          return new Response(
            JSON.stringify({
              ok: true,
              result: { id: 74002, is_bot: true, username: "hilbert_test_bot" },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            result: { url: "https://secret-hook.example/abc" },
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    }),
    (error: unknown) =>
      error instanceof PollFenceFailure &&
      /unexpected webhook/u.test(error.message) &&
      !error.message.includes(token) &&
      !error.message.includes("secret-hook.example"),
  );

  await assert.rejects(
    verifyTelegramBotIdentity({
      token,
      expectedBotId: "99999",
      fetchImpl: fetchOk,
    }),
    (error: unknown) =>
      error instanceof PollFenceFailure && error.exitCode === 76,
  );
});

void test("preflight CLI issues/verifies/revokes grants and rejects tampered files", async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, "grant.json");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, HILBERT_HOST_ID: "hub-test" },
    });
  const issued = run(
    "grant",
    "issue",
    "--file",
    file,
    "--bot-id",
    "74002",
    "--generation",
    "2",
  );
  assert.equal(issued.status, 0, issued.stderr);
  const issuedJson = JSON.parse(issued.stdout) as Record<string, unknown>;
  assert.equal(issuedJson.bot_id, "74002");
  assert.equal(issuedJson.host_id, "hub-test");
  assert.equal(issuedJson.generation, 2);
  assert.equal((await stat(file)).mode & 0o777, 0o600);

  const verified = run(
    "grant",
    "verify",
    "--file",
    file,
    "--bot-id",
    "74002",
    "--host-id",
    "hub-test",
  );
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).ok, true);

  const mismatch = run(
    "grant",
    "verify",
    "--file",
    file,
    "--bot-id",
    "99999",
  );
  assert.equal(mismatch.status, 76);
  assert.equal(JSON.parse(mismatch.stdout).ok, false);

  const revoked = run("grant", "revoke", "--file", file);
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.equal((await readGrantFileStatus(file)).status, "revoked");
  const afterRevoke = run("grant", "verify", "--file", file);
  assert.equal(afterRevoke.status, 76);
});

void test("CLI verify-bot and preflight subcommands run redacted checks with expected statuses", async (t) => {
  const dir = await tempDir(t);
  const preload = pathToFileURL(
    join(ROOT, "test/poll-handoff/fixtures/cli-fetch-mock.mjs"),
  ).href;
  const token = "74002:cli-secret-token";
  const callLog = join(dir, "telegram-calls.log");
  const runCli = (args: string[], extraEnv: Record<string, string> = {}) =>
    spawnSync(process.execPath, ["--import", preload, CLI, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        TELEGRAM_BOT_TOKEN: token,
        CLI_MOCK_CALL_LOG: callLog,
        ...extraEnv,
      },
    });
  const ok = runCli(["verify-bot", "--expected-bot-id", "74002"]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).ok, true);
  assert.equal(JSON.parse(ok.stdout).bot_id, "74002");
  assert.doesNotMatch(ok.stdout, /cli-secret-token/u);
  assert.deepEqual(
    (await readFile(callLog, "utf8")).trim().split("\n"),
    ["getMe", "getWebhookInfo"],
  );

  await writeFile(callLog, "", { mode: 0o600 });
  const webhook = runCli(["verify-bot"], {
    CLI_MOCK_TELEGRAM_MODE: "webhook",
  });
  assert.notEqual(webhook.status, 0);
  const webhookJson = JSON.parse(webhook.stdout) as {
    ok: boolean;
    error: string;
    code: string;
  };
  assert.equal(webhookJson.ok, false);
  assert.equal(webhookJson.code, "telegram_preflight_unexpected_webhook");
  assert.doesNotMatch(webhook.stdout, /cli-secret-token|hidden-webhook/u);
  assert.deepEqual(
    (await readFile(callLog, "utf8")).trim().split("\n"),
    ["getMe", "getWebhookInfo"],
  );

  const dataDir = join(dir, "data");
  const guardDir = join(dir, "guard");
  await mkdir(dataDir, { mode: 0o700 });
  await mkdir(guardDir, { mode: 0o700 });
  await writeFile(join(dataDir, "telegram-offset.json"), JSON.stringify({ offset: 10 }), {
    mode: 0o600,
  });
  const preflightOk = runCli([
    "preflight",
    "--data-dir",
    dataDir,
    "--lock-dir",
    guardDir,
    "--expect-grant",
    "absent",
  ]);
  assert.equal(preflightOk.status, 0, preflightOk.stderr);
  assert.equal(JSON.parse(preflightOk.stdout).ok, true);
  await commitBatchToDurableInbox({
    file: join(dataDir, "telegram-poll-inbox.json"),
    botId: "74002",
    items: [{ update: messageUpdate(11) }],
  });
  const preflightPending = runCli([
    "preflight",
    "--data-dir",
    dataDir,
    "--lock-dir",
    guardDir,
    "--expect-grant",
    "absent",
  ]);
  assert.notEqual(preflightPending.status, 0);
  assert.equal(JSON.parse(preflightPending.stdout).ok, false);
  assert.match(JSON.parse(preflightPending.stdout).reason, /pending handoff/u);
});

void test("preflight helper verifies source quiescence and durable offset continuity", async (t) => {
  const dir = await tempDir(t);
  const dataDir = join(dir, "data");
  const guardDir = join(dir, "guard");
  await mkdir(dataDir, { mode: 0o700 });
  await mkdir(guardDir, { mode: 0o700 });
  const offsetFile = join(dataDir, "telegram-offset.json");
  const inboxFile = join(dataDir, "telegram-poll-inbox.json");
  await writeFile(offsetFile, JSON.stringify({ offset: 101 }), { mode: 0o600 });
  assert.deepEqual(
    await verifyDurableOffsetContinuity({ inboxFile, offsetFile }),
    {
      ok: true,
      offset: 101,
      highestDurableUpdateId: null,
      pendingIngested: 0,
    },
  );

  const clean = await verifySourceQuiescence({
    dataDir,
    guardBaseDir: guardDir,
    expectGrant: "absent",
  });
  assert.equal(clean.ok, true, clean.reason);

  // Pending ingested update fails quiescence/continuity.
  await commitBatchToDurableInbox({
    file: inboxFile,
    botId: "74002",
    items: [{ update: messageUpdate(100) }],
  });
  const pending = await verifyDurableOffsetContinuity({ inboxFile, offsetFile });
  assert.equal(pending.ok, false);
  assert.equal(pending.pendingIngested, 1);
  const pendingQuiescence = await verifySourceQuiescence({
    dataDir,
    guardBaseDir: guardDir,
    expectGrant: "absent",
  });
  assert.equal(pendingQuiescence.ok, false);
  assert.match(pendingQuiescence.reason ?? "", /pending handoff/u);

  // Offset behind highest durably ingested update fails.
  await markDurableInboxEntry({
    file: inboxFile,
    botId: "74002",
    updateId: 100,
    status: "dispatched",
  });
  await writeFile(offsetFile, JSON.stringify({ offset: 100 }), { mode: 0o600 });
  const behind = await verifyDurableOffsetContinuity({ inboxFile, offsetFile });
  assert.equal(behind.ok, false);
  assert.match(behind.reason ?? "", /behind/u);

  // Restore continuity, then prove a live lock owner blocks quiescence.
  await writeFile(offsetFile, JSON.stringify({ offset: 101 }), { mode: 0o600 });
  const processStart = readProcessStartIdentity(process.pid);
  assert.ok(processStart);
  await writeFile(
    join(guardDir, "telegram-poll-owner.json"),
    JSON.stringify({
      schema: "iva-telegram-poll-owner/v2",
      pid: process.pid,
      processStart,
      nonce: "a".repeat(32),
    }),
    { mode: 0o600 },
  );
  const live = await verifySourceQuiescence({
    dataDir,
    guardBaseDir: guardDir,
    expectGrant: "absent",
  });
  assert.equal(live.ok, false);
  assert.equal(live.activePollerPid, process.pid);
  assert.match(live.reason ?? "", /active poller/u);

  // Unacknowledged latch also blocks source quiescence.
  await rm(join(guardDir, "telegram-poll-owner.json"));
  await writeConflictLatch(join(dataDir, "telegram-poll-conflict-latch.json"), {
    bot_id: "74002",
    host_id: "hub-test",
    generation: 1,
    reason: "Conflict",
    kind: "conflict",
  });
  const latched = await verifySourceQuiescence({
    dataDir,
    guardBaseDir: guardDir,
    expectGrant: "absent",
  });
  assert.equal(latched.ok, false);
  assert.equal(latched.conflict_latch, true);
});
