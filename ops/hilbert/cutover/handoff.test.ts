import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  mkdirSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { stage, barrier } from "./barrier.ts";
import { validatePlan, freeze, enablePoll, enableStack, finalizeEnable } from "./handoff.ts";
import { nextAuthority } from "./authority.ts";
import { bridge, core, mask, masked, mcp, poll, relay, restore, limits } from "./units.ts";
import { activeReturn } from "./proof.ts";
import { digest } from "../bundle/release.ts";
import { buildHilbertScope, scopeAuthAttributes } from "../../../agent/lib/hilbert-scope.ts";

const ops = join(import.meta.dirname, "..");
function temp(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "hub-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}
const write = (path: string, data: any) =>
  writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data), {
    mode: 0o600,
  });
const iso = (offset = 0) => new Date(Date.now() + offset).toISOString();

test("source mask archives local file + drop-ins, checks effective state, restore requires flattened pin", (t) => {
  const home = temp(t),
    local = join(home, ".config/systemd/user"),
    saved = join(home, "archive");
  mkdirSync(local, { recursive: true });
  const file = join(local, poll);
  write(file, "unit");
  mkdirSync(file + ".d");
  const hash = digest(file);
  let state = "loaded";
  const run = (...args: string[]) => {
    if (args[0] === "mask") {
      symlinkSync("/dev/null", file);
      state = "masked";
    }
    return (
      (
        {
          LoadState: state,
          ActiveState: "inactive",
          UnitFileState: state,
        } as any
      )[args[2]?.slice(11)] ?? ""
    );
  };
  assert.throws(() => masked(poll, run));
  mask(home, saved, poll, run);
  assert.ok(existsSync(join(saved, poll + ".d")));
  assert.throws(() => restore(home, saved, poll, hash, run));
  rmSync(join(saved, poll + ".d"), { recursive: true });
  restore(home, saved, poll, hash, run);
  assert.equal(digest(file), hash);
});
test("freeze waits out HTTP; no start if a last-moment guard fails", async () => {
  let ms = 0;
  const calls: string[] = [];
  const run = (...args: string[]) => {
    calls.push(args.join(" "));
    return (
      (
        {
          ControlGroup: "/nonexistent-test-cgroup",
          ActiveState: ms ? "inactive" : "active",
          Result: "success",
          ExecMainStatus: "0",
          LoadState: "loaded",
        } as any
      )[args[2]?.slice(11)] ?? ""
    );
  };
  await freeze(run, (async (n: number) => {
    ms = n;
  }) as never);
  assert.equal(ms, 35000);
  assert.ok(calls.some((c) => c.includes("SIGUSR1")));
  let n = 0;
  assert.throws(() =>
    enablePoll(() => {
      if (++n === 3) throw Error("CAP_BLOCKED");
    }, run),
  );
  assert.ok(!calls.some((c) => c.startsWith("start ")));
  enablePoll(() => {}, run);
  assert.equal(calls.at(-1), "start " + poll);
});
test("reverse stack restores worker units before start; only hub enables bridge", () => {
  const calls: string[] = [];
  const restoreUnit = (unit: string) => calls.push(`restore ${unit}`);
  const run = (...args: string[]) => {
    calls.push(args.join(" "));
    return "";
  };
  enableStack(true, restoreUnit, run);
  assert.deepEqual(
    calls,
    [relay, mcp, core].flatMap((unit) => [`restore ${unit}`, `enable --now ${unit}`]),
  );
  calls.length = 0;
  enableStack(false, restoreUnit, run);
  assert.deepEqual(
    calls,
    [bridge, relay, mcp, core].map((unit) => `enable --now ${unit}`),
  );
});
test("full latest-state reverse rehearsal: real SQLite, offset and outbox barriers", async (t) => {
  const oldMask = process.umask(0o077);
  t.after(() => {
    process.umask(oldMask);
  });
  const root = temp(t),
    data = join(root, "hilbert-prod/data");
  for (const dir of [
    data,
    join(root, "hilbert-prod/vault"),
    join(root, "hilbert-hq"),
  ])
    mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(data, "turns.sqlite"));
  db.exec("create table turns(id integer)");
  db.close();
  const offset = join(data, "telegram-offset.json");
  function advance(id: number) {
    write(offset, { offset: id + 1 });
    write(join(data, "telegram-poll-inbox.json"), {
      schema: "iva-telegram-poll-inbox/v1",
      entries: {
        ["1:" + id]: {
          bot_id: "1",
          update_id: id,
          status: "dispatched",
          received_at: iso(),
          update: { update_id: id },
        },
      },
    });
  }
  advance(20);
  write(join(data, "stale.pid"), "old");
  const hub = join(root, "hub"),
    worker = join(root, "return");
  const old = await stage(root, hub, "1");
  assert.equal(existsSync(join(hub, "hilbert-prod/data/stale.pid")), false);
  write(offset, { offset: 23 });
  await assert.rejects(barrier(root, "1"), /offset/);
  advance(27);
  const latest = await stage(root, worker, "1");
  assert.notEqual(latest.sha256, old.sha256);
  assert.equal(latest.offset, 28);
  write(join(data, "telegram-poll-pending-sends.json"), "{}");
  await assert.rejects(barrier(root, "1"));
  write(join(worker, "hilbert-prod/data/turns.sqlite"), "broken");
  await assert.rejects(barrier(worker, "1"), /database/);
});
test("BOT_RETURN ACTIVE and budget fence bind G+2; stale, replay and wrong host denied", () => {
  const from = "a".repeat(32),
    to = "b".repeat(32),
    b = { host: to, bot_id: "1", generation: 9 };
  const r = {
    version: 1,
    budget_ok: true,
    remaining_seconds: 600,
    cap_reached: false,
    worker_ready: true,
    gates_closed: true,
    mirror_ack: true,
    maintenance_frozen: true,
    active_jobs: 0,
    pending_power: false,
    observed_at: iso(),
    bot_return: {
      ...b,
      id: "handoff",
      state: "ACTIVE",
      reason: "repair",
      since_utc: iso(-10000),
      review_due_utc: iso(20000),
      owner_receipt: "a".repeat(64),
    },
  };
  assert.equal(activeReturn(r, b), "handoff");
  for (const bad of [
    { remaining_seconds: 0 },
    { cap_reached: true },
    { mirror_ack: false },
    { worker_ready: false },
    { observed_at: iso(-92000) },
    { bot_return: { ...r.bot_return, state: "PREPARING" } },
  ])
    assert.throws(() => activeReturn({ ...r, ...bad }, b));
  const p = {
    direction: "return",
    from,
    to,
    phase: "grant",
    generation: 8,
    bot_id: "1",
    bot_return_id: "handoff",
    no_alternate_runners: true,
    power_frozen: true,
    backup_verified: true,
    guard_ready: true,
    clock_ok: true,
    observed_at: iso(),
    fenced_at: iso(),
    source_masked: true,
    empty_cgroups: true,
    source_revoked: true,
    credential_removed: true,
    http_inflight: 0,
    barrier_sha256: "a".repeat(64),
    release_sha256: "b".repeat(64),
    stack_ready: true,
    poll_masked: true,
    ledger_verified: true,
    recovery_ok: true,
  };
  validatePlan(p, "grant", to);
  assert.throws(() => validatePlan(p, "grant", from));
  assert.throws(() => validatePlan({ ...p, http_inflight: 1 }, "grant", to));
  const grant = JSON.stringify({
    version: 1,
    bot_id: "1",
    host_id: to,
    generation: 7,
    issued_at: iso(),
  });
  const revoked = nextAuthority(
    "revoke",
    { ...p, from: to, generation: 7, drain_exit: 0 },
    grant,
    iso(),
  );
  const current = nextAuthority("grant", p, revoked, iso());
  assert.equal(JSON.parse(current).generation, 9);
  assert.equal(JSON.parse(current).bot_return_id, "handoff");
  assert.throws(() => nextAuthority("grant", p, current, iso()));
});
test("hub core/poll credential split; unsafe env and permissive recovery rejected", (t) => {
  const home = temp(t),
    dir = join(home, ".config/hilbert-prod"),
    tokens = join(home, ".config/hilbert-v4");
  for (const d of [tokens, dir]) mkdirSync(d, { recursive: true });
  for (const k of ["hq-relay-ro", "hq-relay", "sb-mcp"])
    write(join(tokens, k + ".token"), k);
  const common =
    "HILBERT_PRIMARY_BOT_ID=1\nOWNER_USER_ID=1\nTELEGRAM_ALLOWED_USER_IDS=1\nASSISTANT_BEARER=test\nTELEGRAM_WEBHOOK_SECRET_TOKEN=test\n";
  const body =
    common +
    `MODEL_PROVIDER=opencode\nOPENCODE_MODEL=test\nOPENCODE_API_KEY=test\nSECOND_BRAIN_MCP_URL=http://127.0.0.1:18743/mcp\nSECOND_BRAIN_MCP_TOKEN_FILE=${tokens}/sb-mcp.token\nHQ_RELAY_URL=http://127.0.0.1:18742\n`;
  const file = join(dir, "hilbert.env"),
    check = (mode: string, env: NodeJS.ProcessEnv = {}) =>
      spawnSync(join(ops, "check-prod-env.sh"), [mode], { env: { HOME: home, ...env } })
        .status;
  const delivery = join(tokens, "tg-delivery.token");
  const poll = join(dir, "poll.env");
  const pollBody = common + "TELEGRAM_BOT_TOKEN=1:fixture\n";
  write(file, body);
  write(poll, pollBody);
  for (const mode of ["--hub-mode", "--hub-poll"]) assert.notEqual(check(mode), 0);
  for (const [mode, path, contents, collisions] of [
    ["--hub-mode", file, body, ["hq-relay-ro", "sb-mcp"]],
    ["--hub-poll", poll, pollBody, ["hq-relay"]],
  ] as const) {
    for (const secret of collisions) {
      write(delivery, secret + "\n");
      assert.notEqual(check(mode), 0);
    }
    write(delivery, "tg-delivery");
    assert.equal(check(mode, { HILBERT_TELEGRAM_DELIVERY_TOKEN_FILE: delivery }), 0);
    assert.notEqual(check(mode, { HILBERT_TELEGRAM_DELIVERY_TOKEN_FILE: file }), 0);
    assert.notEqual(check(mode, { HILBERT_TELEGRAM_DELIVERY_TOKEN: "" }), 0);
    for (const key of ["SOCKET", "TOKEN", "TOKEN_FILE"]) {
      write(path, contents + `HILBERT_TELEGRAM_DELIVERY_${key}=bad\n`);
      assert.notEqual(check(mode), 0);
    }
    write(path, contents);
  }
  assert.equal(check("--hub-mode"), 0);
  for (const key of [
    "TELEGRAM_BOT_TOKEN",
    "HQ_RELAY_RW_TOKEN",
    "HQ_RELAY_TOKEN_FILE",
    "NODE_OPTIONS",
    "HILBERT_HUB_MODE",
  ]) {
    write(file, body + key + "=bad\n");
    assert.notEqual(check("--hub-mode"), 0);
  }
  assert.equal(check("--hub-poll"), 0);
  assert.equal(
    spawnSync(process.execPath, [
      "--import",
      join(import.meta.dirname, "strict-recovery.ts"),
      "-e",
      `console.error('failed')`,
    ]).status,
    1,
  );
});
test("unit limits, diagnostic policy, fail closed outside delegated core", () => {
  for (const [name, [high, max]] of Object.entries(limits)) {
    const s = readFileSync(join(ops, "units", name), "utf8");
    for (const key of [
      `MemoryHigh=${high}M`,
      `MemoryMax=${max}M`,
      "MemorySwapMax=0",
    ])
      assert.ok(s.includes(key));
    if (name.endsWith(".service"))
      for (const key of [
        "NoNewPrivileges=true",
        "Slice=hilbert.slice",
        "OOMPolicy=stop",
        "RestartSec=5s",
        "StartLimitBurst=3",
      ])
        assert.ok(s.includes(key));
    if (name === mcp) {
      const start = s.split("\n").find((line) => line.startsWith("ExecStart="));
      assert.ok(start?.includes("--snapshot-dir %h/.local/state/hilbert-sb/snapshots"));
      assert.ok(start?.includes("--journal %h/.local/state/hilbert-sb/journal.json"));
    }
    assert.ok(!s.includes("ExecStartPre=-"));
  }
  const dir = join(ops, "sandbox");
  assert.deepEqual(
    JSON.parse(readFileSync(join(dir, "hub-helper-policy.json"), "utf8"))
      .production_child_helpers,
    [],
  );
  const result = spawnSync("/bin/bash", ["-p", join(dir, "hub-bwrap-canary.sh")], {
    env: {}, encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SANDBOX_UNAVAILABLE/);
});


function sessionFixture(t: TestContext) {
  const oldMask = process.umask(0o077);
  t.after(() => {
    process.umask(oldMask);
  });
  const home = temp(t);
  const state = join(home, ".local/state");
  const config = join(home, ".config/hilbert-prod");
  const data = join(state, "hilbert-prod/data");
  const vault = join(state, "hilbert-prod/vault");
  const sessions = join(data, "sessions");
  for (const dir of [config, data, vault, join(state, "hilbert-hq"), sessions])
    mkdirSync(dir, { recursive: true });
  write(
    join(config, "hilbert.env"),
    [
      "OWNER_USER_ID=1001",
      "TELEGRAM_ALLOWED_USER_IDS=1001,2002",
      "TELEGRAM_ALLOWED_GROUP_IDS=-100555",
      "HILBERT_PRIMARY_BOT_ID=123456",
      "",
    ].join("\n"),
  );
  const db = new DatabaseSync(join(data, "turns.sqlite"));
  db.exec("create table turns(id integer)");
  db.close();
  write(join(data, "telegram-offset.json"), { offset: 2 });
  write(join(data, "telegram-poll-inbox.json"), {
    schema: "iva-telegram-poll-inbox/v1",
    entries: {
      "1:1": {
        bot_id: "1",
        update_id: 1,
        status: "dispatched",
        received_at: iso(),
        update: { update_id: 1 },
      },
    },
  });

  // Deliberately minimal operator env: no HILBERT_HUB_MODE or bot tokens.
  const scopeEnv: NodeJS.ProcessEnv = {
    OWNER_USER_ID: "1001",
    TELEGRAM_ALLOWED_USER_IDS: "1001,2002",
    TELEGRAM_ALLOWED_GROUP_IDS: "-100555",
    HILBERT_PRIMARY_BOT_ID: "123456",
    HILBERT_HUB_MODE: "1",
    ASSISTANT_DATA_DIR: data,
    ASSISTANT_VAULT_DIR: vault,
  };
  const principal = (scope: ReturnType<typeof buildHilbertScope>, botId = "123456") => ({
    authenticator: "telegram-webhook",
    principalType: "user",
    issuer: scope.role === "group" ? `telegram:${scope.chatId}` : "telegram",
    principalId: scope.role === "group"
      ? `telegram:${scope.chatId}:${scope.userId}`
      : `telegram:${scope.userId}`,
    attributes: {
      ...scopeAuthAttributes(scope),
      user_id: scope.userId,
      chat_id: scope.chatId,
      chat_type: scope.role === "group" ? "supergroup" : "private",
      bot_id: botId,
    },
  });
  const authWith = (scope: ReturnType<typeof buildHilbertScope>, source: string) => {
    const p = principal(scope);
    p.attributes = { ...p.attributes, hilbert_scope_vault: source };
    return { initiator: p, current: p };
  };
  const ownerScope = buildHilbertScope("owner", "1001", "1001", scopeEnv);
  const guestScope = buildHilbertScope("guest_dm", "2002", "2002", scopeEnv);
  const ownerGroupScope = buildHilbertScope("group", "-100555", "1001", scopeEnv, false);
  const groupSource = "/source-host/srv/iva/data/scopes/group--100555";
  write(join(sessions, "iva_owner.json"), {
    id: "iva_owner",
    auth: authWith(ownerScope, "/source-host/srv/iva/vault"),
  });
  write(join(sessions, "iva_guest.json"), {
    id: "iva_guest",
    auth: authWith(guestScope, "/source-host/srv/iva/data/scopes/dm-2002"),
  });
  write(join(sessions, "iva_owner_group.json"), {
    id: "iva_owner_group",
    auth: authWith(ownerGroupScope, groupSource),
  });
  const tamperedRaw = JSON.stringify({
    id: "iva_tampered",
    auth: authWith(ownerScope, "/source-host/srv/iva/vault/../vault"),
  });
  writeFileSync(join(sessions, "iva_tampered.json"), tamperedRaw, { mode: 0o644 });
  return {
    home,
    state,
    config,
    data,
    vault,
    sessions,
    ownerScope,
    guestScope,
    ownerGroupScope,
    authWith,
    tamperedRaw,
    groupSource,
  };
}

test("stack -> enable keeps barrier_sha256 untouched until enablePoll, then stops poll/core, normalizes, starts core/poll", async (t) => {
  const f = sessionFixture(t);
  const signed = await barrier(f.state, "1");
  const calls: string[] = [];
  let shaBeforeEnablePoll: string | null = null;
  let ownerGroupVaultAtCoreStart: string | null = null;
  const run = (...args: string[]) => {
    calls.push(args.join(" "));
    if (args[0] === "start" && args[1] === core) {
      ownerGroupVaultAtCoreStart = JSON.parse(
        readFileSync(join(f.sessions, "iva_owner_group.json"), "utf8"),
      ).auth.current.attributes.hilbert_scope_vault;
    }
    return "";
  };
  const normalized = await finalizeEnable(
    f.home,
    async () => {
      // Simulates the enable-phase checkState()/guard() immediately before enablePoll().
      shaBeforeEnablePoll = (await barrier(f.state, "1")).sha256;
      calls.push("enablePoll");
    },
    {},
    run,
  );
  assert.equal(shaBeforeEnablePoll, signed.sha256);
  assert.equal(normalized, 3);
  assert.deepEqual(calls, [
    "enablePoll",
    `stop ${poll}`,
    `stop ${core}`,
    `start ${core}`,
    `start ${poll}`,
  ]);
  assert.equal(
    ownerGroupVaultAtCoreStart,
    join(f.data, "scopes/group--100555"),
  );

  const read = (name: string) =>
    JSON.parse(readFileSync(join(f.sessions, name), "utf8"));
  assert.equal(
    read("iva_owner.json").auth.current.attributes.hilbert_scope_vault,
    f.vault,
  );
  assert.equal(
    read("iva_guest.json").auth.current.attributes.hilbert_scope_vault,
    join(f.data, "scopes/dm-2002"),
  );
  assert.equal(
    read("iva_owner_group.json").auth.current.attributes.hilbert_scope_vault,
    ownerGroupVaultAtCoreStart,
  );
  assert.equal(readFileSync(join(f.sessions, "iva_tampered.json"), "utf8"), f.tamperedRaw);
  assert.notEqual((await barrier(f.state, "1")).sha256, signed.sha256);
});

test("session updated or deleted/reset before stop core is preserved and never resurrected", async (t) => {
  const f = sessionFixture(t);
  // Add another stale session; ownerGroup and extra stay stale after the race.
  const extraSource = "/source-host/srv/iva/data/scopes/dm-2002";
  write(join(f.sessions, "iva_extra.json"), {
    id: "iva_extra",
    auth: f.authWith(f.guestScope, extraSource),
  });
  const updated = {
    id: "iva_owner",
    marker: "updated-before-stop-core",
    auth: f.authWith(f.ownerScope, f.ownerScope.vaultDir),
  };
  const updatedRaw = JSON.stringify(updated, null, 2);
  let count = -1;
  const run = (...args: string[]) => {
    if (args[0] === "stop" && args[1] === core) {
      // Simulate a concurrent turn commit and a /new reset racing up to the barrier.
      writeFileSync(join(f.sessions, "iva_owner.json"), updatedRaw, { mode: 0o600 });
      rmSync(join(f.sessions, "iva_guest.json"));
    }
    return "";
  };
  count = await finalizeEnable(f.home, () => {}, {}, run);
  assert.equal(count, 2);
  assert.equal(readFileSync(join(f.sessions, "iva_owner.json"), "utf8"), updatedRaw);
  assert.equal(existsSync(join(f.sessions, "iva_guest.json")), false);
  assert.equal(
    JSON.parse(readFileSync(join(f.sessions, "iva_extra.json"), "utf8")).auth.current
      .attributes.hilbert_scope_vault,
    join(f.data, "scopes/dm-2002"),
  );
});

test("failed enablePoll never calls stop/normalize and leaves barrier_sha256 unchanged", async (t) => {
  const f = sessionFixture(t);
  const signed = await barrier(f.state, "1");
  const before = Object.fromEntries(
    ["iva_owner.json", "iva_guest.json", "iva_owner_group.json", "iva_tampered.json"].map(
      (name) => [name, readFileSync(join(f.sessions, name), "utf8")],
    ),
  );
  const calls: string[] = [];
  await assert.rejects(
    () =>
      finalizeEnable(
        f.home,
        () => {
          throw new Error("enablePoll failed");
        },
        {},
        (...args: string[]) => {
          calls.push(args.join(" "));
          return "";
        },
      ),
    /enablePoll failed/,
  );
  assert.deepEqual(calls, []);
  for (const [name, raw] of Object.entries(before))
    assert.equal(readFileSync(join(f.sessions, name), "utf8"), raw, name);
  assert.equal((await barrier(f.state, "1")).sha256, signed.sha256);
});

test("finalizeEnable skips stop/start entirely when no session needs normalization", async (t) => {
  const f = sessionFixture(t);
  // Normalize once, then re-run against an already canonical sessions dir.
  const firstCalls: string[] = [];
  const first = await finalizeEnable(f.home, () => {}, {}, (...args: string[]) => {
    firstCalls.push(args.join(" "));
    return "";
  });
  assert.equal(first, 3);
  assert.ok(firstCalls.length > 0);
  const secondCalls: string[] = [];
  const second = await finalizeEnable(f.home, () => {}, {}, (...args: string[]) => {
    secondCalls.push(args.join(" "));
    return "";
  });
  assert.equal(second, 0);
  assert.deepEqual(secondCalls, []);
});
