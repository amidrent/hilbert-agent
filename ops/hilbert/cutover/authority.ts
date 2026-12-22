// Provision a reviewed, root-owned copy OUTSIDE the user-writable runtime for
// revoke/grant. No sudo, power action or credential transfer is implicit here.
import {
  chownSync,
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import {
  parseOwnershipGrant,
  parseRevokedGrantMarker,
  REVOKED_GRANT_SCHEMA,
  serializeOwnershipGrant,
} from "../poll-fence/grant.ts";
import { machine, pin, readProof, returnReceipt, natural } from "./proof.ts";
import { validatePlan } from "./handoff.ts";
import { requireOK } from "../bundle/release.ts";

const file = "/etc/hilbert/poll-grant.json";
export function nextAuthority(
  phase: string,
  p: any,
  old: string | undefined,
  at: string,
) {
  if (phase === "revoke") {
    const grant = parseOwnershipGrant(old ?? "");
    requireOK(
      grant.bot_id === p.bot_id &&
        grant.host_id === p.from &&
        grant.generation === p.generation &&
        p.drain_exit === 0 &&
        p.http_inflight === 0,
      "wrong source",
    );
    return JSON.stringify({
      schema: REVOKED_GRANT_SCHEMA,
      bot_id: p.bot_id,
      host_id: p.from,
      generation: p.generation,
      revoked_at: at,
    });
  }
  requireOK(
    phase === "grant" &&
      p.recovery_ok === true &&
      p.stack_ready === true &&
      p.ledger_verified === true &&
      p.poll_masked === true,
    "not ready",
  );
  if (old !== undefined) {
    const marker = parseRevokedGrantMarker(old);
    requireOK(
      marker &&
        marker.host_id === p.to &&
        marker.bot_id === p.bot_id &&
        marker.generation === p.generation - 1,
      "grant replay",
    );
  } else
    requireOK(
      p.direction === "hub" && p.first_install === true,
      "missing high water",
    );
  return serializeOwnershipGrant({
    version: 1,
    host_id: p.to,
    bot_id: p.bot_id,
    generation: p.generation + 1,
    issued_at: at,
    ...(p.direction === "return" ? { bot_return_id: p.bot_return_id } : {}),
  });
}
function main() {
  const [phase, proof] = process.argv.slice(2);
  if (phase === "startup") {
    const grant = parseOwnershipGrant(readFileSync(file, "utf8"));
    requireOK(
      grant.host_id === machine() &&
        grant.bot_id === process.env.HILBERT_PRIMARY_BOT_ID,
      "binding",
    );
    if (grant.bot_return_id || process.env.HILBERT_RETURN_WORKER === "1") {
      requireOK(
        grant.bot_return_id ===
          returnReceipt({
            host: machine(),
            bot_id: grant.bot_id,
            generation: grant.generation,
          }),
        "BOT_RETURN binding",
      );
    }
    return;
  }
  requireOK(process.getuid!() === 0, "root operator only");
  const p = readProof(proof, "handoff", pin("operator"));
  validatePlan(p, phase, machine());
  requireOK(natural(p.service_uid) && p.service_uid > 0, "service UID");
  const tmp = file + ".pending";
  const fd = openSync(tmp, "wx", 0o600); // stale intent after a crash requires human reconciliation
  try {
    const s = lstatSync(file, { throwIfNoEntry: false });
    requireOK(!s || s.isFile(), "invalid file");
    const bytes = nextAuthority(
      phase,
      p,
      s ? readFileSync(file, "utf8") : undefined,
      new Date().toISOString(),
    );
    if (p.direction === "return")
      requireOK(
        returnReceipt({
          host: p.to,
          bot_id: p.bot_id,
          generation: p.generation + 1,
        }) === p.bot_return_id,
        "interlock",
      );
    writeFileSync(fd, bytes);
    chownSync(tmp, p.service_uid, -1);
    fsyncSync(fd);
    renameSync(tmp, file);
    const dir = openSync("/etc/hilbert", "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } finally {
    closeSync(fd);
  }
}
if (import.meta.main) {
  try {
    main();
  } catch {
    console.error("POLL_AUTHORITY_BLOCKED");
    process.exitCode = 76;
  }
}
