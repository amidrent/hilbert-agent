import { DatabaseSync } from "node:sqlite";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { digest, requireOK } from "../bundle/release.ts";
import {
  verifyDurableOffsetContinuity,
  loadDurableInbox,
} from "../poll-fence/durable-inbox.ts";
import { readPendingSends } from "../poll-fence/pending-sends.ts";
import { sha } from "./proof.ts";

const roots = ["hilbert-prod/data", "hilbert-prod/vault", "hilbert-hq"];
const skip = (s: string) =>
  s === "locks" || s.endsWith(".lock") || s.endsWith(".pid") || s.endsWith(".tick");
function inspect(path: string) {
  const stat = lstatSync(path);
  requireOK(
    stat.uid === process.getuid!() &&
      !stat.isSymbolicLink() &&
      !(stat.mode & 0o022),
    "ownership or link",
  );
  return stat;
}
function files(root: string, path: string, result: Record<string, string>) {
  const dir = join(root, path);
  requireOK(inspect(dir).isDirectory(), "state directory");
  for (const name of readdirSync(dir).sort()) {
    if (skip(name)) continue;
    const rel = join(path, name),
      file = join(root, rel),
      s = inspect(file);
    if (s.isDirectory()) {
      files(root, rel, result);
      continue;
    }
    requireOK(
      s.isFile() && s.nlink === 1 && !/-(?:wal|shm|journal)$/.test(name),
      "unclosed database or special file",
    );
    const fd = openSync(file, "r"),
      buf = Buffer.alloc(16);
    try {
      readSync(fd, buf);
    } finally {
      closeSync(fd);
    }
    if (
      buf.toString() === "SQLite format 3\0" ||
      /\.(sqlite3?|db)$/i.test(name)
    ) {
      requireOK(buf.toString() === "SQLite format 3\0", "invalid database");
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const rows = db.prepare("PRAGMA integrity_check(1)").all();
        requireOK(
          rows.length === 1 && rows[0].integrity_check === "ok",
          "DB integrity",
        );
      } finally {
        db.close();
      }
    }
    result[rel] = digest(file);
  }
}
export async function barrier(root: string, bot: string) {
  inspect(join(root, "hilbert-prod"));
  const data = join(root, roots[0]),
    inboxFile = join(data, "telegram-poll-inbox.json"),
    offsetFile = join(data, "telegram-offset.json");
  const report = await verifyDurableOffsetContinuity({ inboxFile, offsetFile });
  requireOK(
    report.ok &&
      report.offset !== null &&
      report.highestDurableUpdateId !== null &&
      report.offset === report.highestDurableUpdateId + 1,
    "offset continuity",
  );
  const inbox = await loadDurableInbox(inboxFile);
  requireOK(
    Object.values(inbox.entries).every((e) => e.bot_id === bot),
    "bot mismatch",
  );
  const outbox = await readPendingSends(
    join(data, "telegram-poll-pending-sends.json"),
  );
  requireOK(outbox.sends.length === 0, "hold uncertain sends");
  const hashes: Record<string, string> = {};
  for (const name of roots) files(root, name, hashes);
  const body = {
    version: 1,
    bot_id: bot,
    offset: report.offset,
    inbox_sha256: sha(JSON.stringify(inbox)),
    outbox_sha256: sha(JSON.stringify(outbox)),
    files: hashes,
  };
  return { ...body, sha256: sha(JSON.stringify(body)) };
}
// Copy ONLY stopped state to a fresh private staging tree. Transport is a
// separate, approved private channel. Verify again in place before promotion.
export async function stage(root: string, stage: string, bot: string) {
  const before = await barrier(root, bot);
  mkdirSync(stage, { mode: 0o700 });
  execFileSync(
    "/usr/bin/rsync",
    [
      "-aR",
      "--exclude=locks",
      "--exclude=*.lock",
      "--exclude=*.pid",
      "--exclude=*.tick",
      "--",
      ...roots,
      stage + "/",
    ],
    { cwd: root },
  );
  for (const dir of [stage, root])
    requireOK(
      (await barrier(dir, bot)).sha256 === before.sha256,
      "state drift",
    );
  return before;
}
