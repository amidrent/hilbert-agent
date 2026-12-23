import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEnv } from "node:util";
import { digest, requireOK, verifyRuntime } from "../bundle/release.ts";
import { readGrantFileStatus } from "../poll-fence/grant.ts";
import {
  verifySourceQuiescence,
  verifyTelegramBotIdentity,
} from "../poll-fence/preflight.ts";
import { probeCoreReadiness } from "../poll-fence/readiness.ts";
import { readRegularFile } from "../poll-fence/files.ts";
import {
  hasStaleSessionVaults,
  normalizeSessionVaultsDir,
} from "../../../agent/lib/hilbert-scope.ts";
import { barrier, stage } from "./barrier.ts";
import {
  fresh,
  hex,
  machine,
  natural,
  pin,
  readProof,
  returnReceipt,
  utc,
} from "./proof.ts";
import {
  core,
  poll,
  mcp,
  relay,
  services,
  bridge,
  prop,
  ctl,
  mask,
  masked,
  restore,
  empty,
  liveUnit,
} from "./units.ts";

const grantFile = "/etc/hilbert/poll-grant.json";
const home = homedir(),
  config = join(home, ".config/hilbert-prod"),
  state = join(home, ".local/state"),
  pollEnv = join(config, "poll.env");
const load = async (file: string) =>
  parseEnv(await readRegularFile(file, { mode: 0o600 }));
const mem = () =>
  Number(
    /^MemAvailable:\s+(\d+) kB$/m.exec(
      readFileSync("/proc/meminfo", "utf8"),
    )?.[1],
  ) / 1024;
export function validatePlan(
  p: any,
  phase: string,
  host: string,
  now = Date.now(),
) {
  requireOK(
    p.phase === phase &&
      fresh(p.observed_at, 90000, now) &&
      ["hub", "return"].includes(p.direction) &&
      typeof p.bot_id === "string" &&
      /^[1-9]\d*$/.test(p.bot_id) &&
      natural(p.generation) &&
      p.generation > 0 &&
      Number.isSafeInteger(p.generation + 1),
    "stale or invalid plan",
  );
  requireOK(
    [p.from, p.to].every(
      (s) => typeof s === "string" && /^[0-9a-f]{32}$/.test(s),
    ) &&
      p.from !== p.to &&
      host ===
        (["preflight", "freeze", "revoke", "fence"].includes(phase)
          ? p.from
          : p.to),
    "host binding",
  );
  requireOK(
    p.no_alternate_runners === true &&
      p.backup_verified === true &&
      p.power_frozen === true &&
      p.guard_ready === true &&
      p.clock_ok === true,
    "unsafe preflight",
  );
  if (["stack", "grant", "enable"].includes(phase)) {
    requireOK(
      p.source_masked === true &&
        p.empty_cgroups === true &&
        p.source_revoked === true &&
        p.credential_removed === true &&
        p.http_inflight === 0 &&
        hex(p.barrier_sha256) &&
        hex(p.release_sha256) &&
        fresh(p.fenced_at, 300000, now),
      "source fence",
    );
  }
}
export async function freeze(run = ctl, wait = sleep) {
  const group = prop(poll, "ControlGroup", run);
  requireOK(
    group && prop(poll, "ActiveState", run) === "active",
    "source not running",
  );
  run("kill", "--kill-whom=main", "--signal=SIGUSR1", poll);
  await wait(35000);
  requireOK(
    prop(poll, "ActiveState", run) === "inactive" &&
      prop(poll, "Result", run) === "success" &&
      prop(poll, "ExecMainStatus", run) === "0",
    "poll drain incomplete",
  );
  empty(group);
}
export function enableStack(
  reverse: boolean,
  restoreUnit: (unit: string) => void,
  run = ctl,
) {
  for (const unit of reverse ? [relay, mcp, core] : [bridge, relay, mcp, core]) {
    if (reverse) restoreUnit(unit);
    run("enable", "--now", unit);
  }
}
export function enablePoll(check: () => void, run = ctl, install = () => {}) {
  check();
  run("unmask", poll);
  install();
  run("daemon-reload");
  requireOK(prop(poll, "LoadState", run) === "loaded", "poll not installed");
  check();
  run("enable", poll);
  check();
  run("start", poll);
}
export async function finalizeEnable(
  home: string,
  enable: () => void | Promise<void>,
  baseEnv: NodeJS.ProcessEnv = process.env,
  run = ctl,
): Promise<number> {
  // Keep the barrier_sha256 state untouched until enable succeeds.
  await enable();
  const config = join(home, ".config/hilbert-prod");
  const state = join(home, ".local/state");
  const coreEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...(await load(join(config, "hilbert.env"))),
    HILBERT_ENABLED: "1",
    HILBERT_HUB_MODE: "1",
    ASSISTANT_DATA_DIR: join(state, "hilbert-prod/data"),
    ASSISTANT_VAULT_DIR: join(state, "hilbert-prod/vault"),
  };
  const sessionsDir = join(state, "hilbert-prod/data/sessions");
  if (!hasStaleSessionVaults(sessionsDir, coreEnv)) return 0;
  // Quiesce all SessionManager writers before rewriting persisted session auth,
  // then reload the normalized records by starting Core before the Poller.
  run("stop", poll);
  run("stop", core);
  try {
    return normalizeSessionVaultsDir(sessionsDir, coreEnv);
  } finally {
    run("start", core);
    run("start", poll);
  }
}
async function main() {
  process.umask(0o077);
  const [phase, file, output] = process.argv.slice(2);
  const p = readProof(file, "handoff", pin("operator"));
  const source = ["preflight", "freeze", "fence"].includes(phase),
    reverse = p.direction === "return";
  const guard = () => {
    validatePlan(p, phase, machine());
    if (reverse)
      requireOK(
        returnReceipt({
          host: p.to,
          generation: p.generation + 1,
          bot_id: p.bot_id,
        }) === p.bot_return_id,
        "BOT_RETURN binding",
      );
  };
  guard();
  const grant = await readGrantFileStatus(grantFile),
    dataDir = join(state, "hilbert-prod/data");
  const quiet = async () => {
    const q = await verifySourceQuiescence({
      dataDir,
      grantFile,
      expectGrant: source ? "revoked" : "valid",
    });
    requireOK(
      q.ok && !q.staleGuardOwner && q.offset !== null,
      "poll not quiescent",
    );
  };
  if (source) {
    if (phase === "fence") {
      requireOK(
        grant.status === "revoked" &&
          grant.marker.generation === p.generation &&
          grant.marker.bot_id === p.bot_id &&
          grant.marker.host_id === p.from &&
          !existsSync(pollEnv) &&
          p.credential_removed === true &&
          p.http_inflight === 0 &&
          p.drain_exit === 0 &&
          utc(p.freeze_at) <= Date.now() - 35000,
        "revoke or drain missing",
      );
      await quiet();
      const archive = join(state, "hilbert-fences", String(p.generation));
      for (const unit of services) {
        requireOK(
          digest(prop(unit, "FragmentPath")) === p.unit_sha256[unit],
          "unit changed",
        );
        mask(home, archive, unit);
      }
      for (const unit of services) masked(unit);
      await quiet();
      const proof = await stage(state, resolve(output), p.bot_id);
      writeFileSync(join(output, "barrier.json"), JSON.stringify(proof), {
        flag: "wx",
      });
      return {
        barrier_sha256: proof.sha256,
        offset: proof.offset,
        source_masked: true,
      };
    }
    requireOK(
      grant.status === "valid" &&
        grant.grant.generation === p.generation &&
        grant.grant.bot_id === p.bot_id &&
        grant.grant.host_id === p.from,
      "wrong source grant",
    );
    const env = await load(pollEnv);
    requireOK(
      env.TELEGRAM_BOT_TOKEN &&
        (
          await verifyTelegramBotIdentity({
            token: env.TELEGRAM_BOT_TOKEN,
            expectedBotId: p.bot_id,
          })
        ).username === "hilbert_ai_bot",
      "bot identity",
    );
    for (const unit of services)
      requireOK(
        digest(prop(unit, "FragmentPath")) === p.unit_sha256[unit],
        "unit pin",
      );
    if (phase === "freeze") {
      requireOK(
        p.dark_verified === true && hex(p.tokenless_delivery_proof),
        "dark stage or tokenless delivery proof missing",
      );
      guard();
      await freeze();
      return { drain_exit: 0 };
    }
    return { preflight: true };
  }
  const root = realpathSync(join(home, "projects/hilbert-runtime/current")),
    dir = join(root, "..");
  verifyRuntime(root, dir, pin("release"));
  requireOK(
    digest(join(dir, "manifest.json")) === p.release_sha256,
    "release binding",
  );
  masked(poll);
  const ready = async () =>
    probeCoreReadiness({
      host: "http://127.0.0.1:8723",
      env: await load(join(config, "hilbert.env")),
    });
  if (phase !== "enable")
    requireOK(
      ["missing", "revoked"].includes(grant.status) && !existsSync(pollEnv),
      "poll authority present",
    );
  if (phase === "baseline") {
    requireOK(
      mem() >= 2096 &&
        execFileSync(
          "loginctl",
          ["show-user", String(process.getuid!()), "-p", "Linger", "--value"],
          { encoding: "utf8" },
        ).trim() === "yes",
      "capacity or linger",
    );
    requireOK(
      !execFileSync("ss", ["-H", "-ltn"], { encoding: "utf8" }).match(
        /:(?:8723|1874[123])\s/,
      ),
      "port occupied",
    );
    return { baseline: true };
  }
  if (phase === "dark") {
    requireOK(
      p.isolated_state === true &&
        p.delivery_disabled === true &&
        hex(p.tokenless_delivery_proof) &&
        p.ro_denied === true &&
        p.bridge_authenticated === true &&
        p.bm25 === true &&
        p.first_image === "SB_UNAVAILABLE" &&
        mem() >= 768,
      "dark stage incomplete",
    );
    for (const unit of [relay, mcp, core, "hilbert.slice"])
      liveUnit(unit, root);
    await ready();
    ctl("reload", core);
    for (const unit of [core, mcp, relay, bridge]) ctl("stop", unit);
    return { dark_verified: true };
  }
  requireOK(phase === "stack" || phase === "enable", "unknown phase");
  const checkState = async () =>
    requireOK(
      (await barrier(state, p.bot_id)).sha256 === p.barrier_sha256,
      "state barrier",
    );
  if (phase === "stack") {
    await checkState();
    guard();
    enableStack(reverse, (unit) =>
      restore(
        home,
        join(state, "hilbert-fences", String(p.generation - 1)),
        unit,
        p.unit_sha256[unit],
      ),
    );
    await ready();
    return { ready: true };
  }
  requireOK(
    grant.status === "valid" &&
      grant.grant.host_id === p.to &&
      grant.grant.bot_id === p.bot_id &&
      grant.grant.generation === p.generation + 1 &&
      grant.grant.bot_return_id === (reverse ? p.bot_return_id : undefined),
    "destination grant",
  );
  requireOK(
    p.recovery_ok === true &&
      hex(p.tokenless_delivery_proof) &&
      p.bridge_authenticated === true &&
      p.relay_ready === true &&
      p.bm25 === true &&
      mem() >= 768,
    "readiness",
  );
  const env = await load(pollEnv);
  requireOK(
    env.TELEGRAM_BOT_TOKEN &&
      (
        await verifyTelegramBotIdentity({
          token: env.TELEGRAM_BOT_TOKEN,
          expectedBotId: p.bot_id,
        })
      ).username === "hilbert_ai_bot",
    "destination identity",
  );
  await ready();
  await quiet();
  await checkState();
  guard();
  if (reverse)
    restore(
      home,
      join(state, "hilbert-fences", String(p.generation - 1)),
      poll,
      p.unit_sha256[poll],
    );
  const normalized_sessions = await finalizeEnable(home, () =>
    enablePoll(guard, ctl, () => {
      const path = join(home, ".config/systemd/user", poll),
        signed = join(root, "ops/hilbert/units", poll);
      if (!reverse && !existsSync(path))
        writeFileSync(path, readFileSync(signed), { flag: "wx" });
      requireOK(
        digest(path) === (reverse ? p.unit_sha256[poll] : digest(signed)),
        "wrong poll unit",
      );
    }),
  );
  return { started: true, normalized_sessions };
}
if (import.meta.main) {
  try {
    console.log(JSON.stringify(await main()));
  } catch (error) {
    console.error(
      error instanceof Error && error.message === "CAP_BLOCKED"
        ? "CAP_BLOCKED"
        : "HANDOFF_BLOCKED",
    );
    process.exitCode = 1;
  }
}
