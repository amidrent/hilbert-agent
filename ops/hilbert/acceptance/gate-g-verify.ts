import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import {
  digest,
  keyId,
  readJSON,
  requireOK,
  spec,
  verifyRuntime,
} from "../bundle/release.ts";
import {
  boot,
  fresh,
  hex,
  machine,
  natural,
  pin,
  proofBytes,
  readProof,
  sha,
  utc,
} from "../cutover/proof.ts";
import { core, ctl, limits, liveUnit, services } from "../cutover/units.ts";
import { readGrantFileStatus } from "../poll-fence/grant.ts";
import { probeCoreReadiness } from "../poll-fence/readiness.ts";
import { readRegularFile } from "../poll-fence/files.ts";

const MiB = 1048576,
  day = 86400000;
const deployed = "LIVE — VERIFICATION PENDING",
  offline = "[CODE ONLY — NOT ENABLED LIVE]";
const units = Object.keys(limits);
export type Binding = {
  manifest_sha256: string;
  host: string;
  boot: string;
  generation: number;
  snapshot: string;
  unit_hashes: Record<string, string>;
};
const positive = (n: unknown) => natural(n) && Number(n) > 0;
const validLive = (p: any) =>
  p?.source === "live" && p.fixture === false && p.spec_sha256 === spec;

// This pure checker can report omissions but can NEVER issue an acceptance.
// The only issuer reads live host state and independently pinned signatures.
export function missingEvidence(
  e: any,
  owner: any,
  b: Binding,
  now = Date.now(),
) {
  const missing: string[] = [];
  function need(ok: unknown, name: string) {
    if (!ok) missing.push(name);
  }
  const bound = (p: any) =>
    validLive(p) &&
    hex(b.manifest_sha256) &&
    p.manifest_sha256 === b.manifest_sha256 &&
    p.host === b.host &&
    p.boot === b.boot &&
    positive(b.generation) &&
    p.generation === b.generation;
  need(
    bound(e) &&
      e?.deployment === "production-hub" &&
      fresh(e.observed_at, 300000, now),
    "live hub, boot, grant and signed release binding",
  );
  need(
    units.every(
      (u) => hex(b.unit_hashes[u]) && b.unit_hashes[u] === e?.unit_hashes?.[u],
    ),
    "signed unit hashes",
  );
  need(
    services.every(
      (u) =>
        e?.worker_isolation?.[u]?.denied === true &&
        hex(e.worker_isolation[u].identity_sha256),
    ),
    "worker isolation from each real unit identity",
  );
  const sandbox = e?.sandbox;
  need(
    sandbox?.ro_read === true &&
      ["credential", "write", "egress", "unknown", "child_tools"].every(
        (k) => sandbox[k] === "DENIED",
      ) &&
      sandbox.child_code === "HUB_EXEC_DISABLED" &&
      positive(sandbox.child_peak_bytes) &&
      sandbox.child_peak_bytes <= 32 * MiB &&
      hex(sandbox.transcript_sha256),
    "sandbox RO canary, child peak and all denials",
  );
  const samples = Array.isArray(e?.samples) ? e.samples : [];
  const first = utc(samples[0]?.at),
    last = utc(samples.at(-1)?.at);
  const during = (v: unknown) => utc(v) >= first && utc(v) <= last;
  need(
    e?.soak === "complete" &&
      last - first >= day &&
      fresh(samples.at(-1)?.at, 300000, now) &&
      last <= utc(e?.observed_at) &&
      samples.every(
        (s: any, i: number) =>
          !i ||
          (utc(s?.at) > utc(samples[i - 1]?.at) &&
            utc(s?.at) - utc(samples[i - 1]?.at) <= 90000),
      ),
    "completed continuous >=24h soak (<=90s gaps)",
  );
  need(
    samples.length &&
      samples.every(
        (s: any) =>
          natural(s?.available_bytes) && s.available_bytes >= 768 * MiB,
      ),
    "soak MemAvailable >=768 MiB",
  );
  need(
    samples.length &&
      samples.every((s: any) =>
        units.every((u) => s?.oom?.[u] === 0 && s?.oom_kill?.[u] === 0),
      ),
    "zero OOM/kill events across soak",
  );
  need(
    samples.length &&
      samples.every((s: any) =>
        units.every(
          (u) =>
            positive(s?.peak_bytes?.[u]) &&
            s.peak_bytes[u] <= limits[u][1] * MiB,
        ),
      ) &&
      positive(e?.cache_peak_bytes) &&
      e.cache_peak_bytes <= 16 * MiB,
    "bounded service, slice and dual-reader cache peaks",
  );
  const sb = e?.sb;
  need(
    sb?.dark === "SB_UNAVAILABLE" && utc(sb.dark_at) < first,
    "dark first image SB_UNAVAILABLE",
  );
  need(
    sb?.bad_update === "SB_STALE" &&
      sb.last_good_query === true &&
      during(sb.stale_at),
    "bad update SB_STALE with last-good BM25",
  );
  need(
    sb?.concurrent === true &&
      during(sb.reloaded_at) &&
      typeof sb.before === "string" &&
      /^\d{8}T\d{9}Z$/.test(sb.before) &&
      sb.before < sb.after &&
      sb.after === b.snapshot &&
      sb.inflight_generation === sb.before &&
      sb.new_query_generation === sb.after &&
      hex(sb.reload_sha256),
    "concurrent committed snapshot replacement inside soak",
  );
  const c = e?.telegram;
  need(
    c?.bot === "@hilbert_ai_bot" &&
      c.origin === "owner" &&
      c.transport === "telegram" &&
      during(c.at) &&
      hex(c.update_sha256) &&
      hex(c.response_sha256) &&
      c.responses === 1 &&
      c.search_mode === "fts_bm25" &&
      c.known_hit === true &&
      natural(c.snapshot_age_s) &&
      c.unavailable_truthful === true,
    "real owner Telegram canary, single reply, BM25, age and truthful unavailable",
  );
  need(
    c?.duplicates === 0 &&
      c.conflicts_409 === 0 &&
      c.max_inflight === 1 &&
      c.pending_preserved === true &&
      during(c.restart_at) &&
      positive(c.offset_before) &&
      c.offset_before === c.first_offset_after &&
      c.restart_continuity === true,
    "poll restart continuity, zero duplicates and 409s",
  );
  need(
    bound(owner) &&
      owner.accepted === true &&
      owner.channel === "telegram" &&
      owner.update_sha256 === c?.update_sha256 &&
      hex(owner.response_sha256) &&
      owner.response_sha256 === c?.response_sha256 &&
      utc(owner.ack_at) >= utc(c?.at) &&
      utc(owner.ack_at) <= now,
    "explicit independent owner acknowledgement",
  );
  const w = e?.worker;
  need(
    w?.load_state === "masked" &&
      w.persistent === true &&
      w.empty_cgroup === true &&
      w.credential_removed === true &&
      w.revoked_generation === b.generation - 1 &&
      hex(w.mask_receipt_sha256),
    "worker poll persistent mask, empty cgroup and revoked credential",
  );
  const r = e?.reverse;
  need(
    r?.bot_return === "ACTIVE" &&
      r.budget_ok === true &&
      r.overlap === 0 &&
      r.source_fenced === true &&
      r.latest_ledger === true &&
      hex(r.receipt_sha256) &&
      r.release_sha256 === b.manifest_sha256,
    "fenced, budgeted reverse-handoff rehearsal",
  );
  return missing;
}

function reserve() {
  const n =
    Number(
      /^MemAvailable:\s+(\d+) kB$/m.exec(
        readFileSync("/proc/meminfo", "utf8"),
      )?.[1],
    ) * 1024;
  requireOK(n >= 768 * MiB, "low reserve");
  return n;
}
function localListeners() {
  const listeners = execFileSync("/usr/bin/ss", ["-H", "-ltn"], {
    encoding: "utf8",
    timeout: 5000,
  })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[3]);
  for (const port of [8723, 18741, 18742, 18743]) {
    const found = listeners.filter((s) => s?.endsWith(":" + port));
    requireOK(
      found.length === 1 && found[0] === "127.0.0.1:" + port,
      "listener",
    );
  }
}
async function collect(dir: string, signer?: string) {
  const missing: string[] = [];
  function measure<T>(name: string, fn: () => T) {
    try {
      return fn();
    } catch {
      missing.push(name);
      return undefined;
    }
  }
  const home = homedir(),
    current = join(home, "projects/hilbert-runtime/current");
  const b: Binding = {
    manifest_sha256: "",
    host: machine(),
    boot: boot(),
    generation: 0,
    snapshot: "",
    unit_hashes: {},
  };
  const root = measure("installed current release", () =>
    realpathSync(current),
  );
  const release = measure(
    "pinned Ed25519 release, ABI and every installed file digest",
    () => {
      requireOK(root, "no runtime");
      const meta = join(root, "..");
      const m = verifyRuntime(root, meta, pin("release"));
      requireOK(
        root ===
          join(
            home,
            "projects/hilbert-runtime/releases",
            m.release_id,
            "runtime",
          ),
        "release pointer",
      );
      b.manifest_sha256 = digest(join(meta, "manifest.json"));
      return m;
    },
  );
  const active = measure(
    "active core",
    () => ctl("is-active", core) === "active",
  );
  if (active !== true && !missing.includes("active core"))
    missing.push("active core");
  for (const unit of units) {
    const hash = measure(
      unit + ": effective properties, signed fragment, runtime and zero OOM",
      () => liveUnit(unit, root ?? current),
    );
    if (hash) b.unit_hashes[unit] = hash;
  }
  const available = measure("live MemAvailable >=768 MiB", reserve);
  measure("exclusive loopback listeners", localListeners);
  try {
    const grant = await readGrantFileStatus("/etc/hilbert/poll-grant.json");
    const env = parseEnv(
      await readRegularFile(join(home, ".config/hilbert-prod/hilbert.env"), {
        mode: 0o600,
      }),
    );
    requireOK(
      grant.status === "valid" &&
        grant.grant.host_id === b.host &&
        grant.grant.bot_id === env.HILBERT_PRIMARY_BOT_ID &&
        grant.grant.bot_return_id === undefined,
      "grant",
    );
    b.generation = grant.grant.generation;
    await probeCoreReadiness({ host: "http://127.0.0.1:8723", env });
  } catch {
    missing.push(
      "authenticated core readiness and current exclusive hub grant",
    );
  }
  measure("serving committed MCP snapshot", () => {
    const state = join(home, ".local/state/hilbert-sb");
    const journal = readJSON(join(state, "journal.json"));
    requireOK(
      journal.phase === "COMMITTED" &&
        journal.active?.generation &&
        hex(journal.active.sha256) &&
        !journal.staged,
      "MCP journal",
    );
    const image = readJSON(join(state, "current/manifest.json"));
    requireOK(
      image.generation === journal.active.generation &&
        image.sha256 === journal.active.sha256,
      "snapshot drift",
    );
    b.snapshot = image.generation;
  });
  const e = measure("operator-signed production observations", () =>
    readProof(
      join(dir, "observations.json"),
      "gate-observations",
      pin("operator"),
    ),
  );
  const owner = measure("owner-signed canary record", () =>
    readProof(join(dir, "owner.json"), "owner-ack", pin("owner")),
  );
  missing.push(...missingEvidence(e, owner, b));
  const key = measure("independent Gate G signer", () => {
    requireOK(signer, "signer");
    const s = lstatSync(signer);
    requireOK(
      s.isFile() && !(s.mode & 0o077) && s.uid === process.getuid!(),
      "unsafe signer",
    );
    const k = createPrivateKey(readFileSync(signer)),
      id = keyId(createPublicKey(k));
    requireOK(
      id === keyId(createPublicKey(readFileSync(pin("gate")))),
      "signer",
    );
    const ids = ["gate", "operator", "owner", "release"].map((r) =>
      keyId(createPublicKey(readFileSync(pin(r as Parameters<typeof pin>[0])))),
    );
    requireOK(new Set(ids).size === 4, "separate pins");
    return k;
  });
  // Never perform even a diagnostic reload on an unverified candidate.
  if (!missing.length)
    measure("live in-unit bwrap canary and denial probes", () => {
      requireOK(realpathSync(current) === root, "current drift");
      ctl("reload", core);
      reserve();
      for (const unit of units)
        requireOK(liveUnit(unit, root!) === b.unit_hashes[unit], "unit drift");
      requireOK(realpathSync(current) === root, "release changed");
    });
  else missing.push("live in-unit bwrap canary (prerequisites pending)");
  if (missing.length || !key || !release)
    return { status: active && root ? deployed : offline, missing };
  const payload = {
    gate: "G",
    status: "LIVE CUTOVER VERIFIED",
    spec_sha256: spec,
    ...b,
    source_shas: release.source_shas,
    artifacts: release.artifacts,
    release_id: release.release_id,
    mem_available_bytes: available,
    started_at: e.samples[0].at,
    ended_at: e.samples.at(-1).at,
    issued_at: new Date().toISOString(),
    owner_ack: true,
    owner_sha256: sha(proofBytes("owner-ack", owner)),
    observations_sha256: sha(proofBytes("gate-observations", e)),
    scheduler_activated: false,
    missing: [],
  };
  return {
    ...payload,
    signature: sign(null, proofBytes("gate-g", payload), key).toString(
      "base64",
    ),
  };
}
if (import.meta.main) {
  try {
    const result = await collect(process.argv[2] ?? ".", process.argv[3]);
    console.log(JSON.stringify(result));
    if (result.missing.length) process.exitCode = 1;
  } catch {
    console.log(
      JSON.stringify({
        status: offline,
        missing: ["host identity or malformed evidence"],
      }),
    );
    process.exitCode = 1;
  }
}
