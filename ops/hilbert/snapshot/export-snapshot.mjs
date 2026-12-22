// Worker only. No credentials or document text on stdout/stderr.
import { backup, DatabaseSync } from 'node:sqlite';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { chmodSync, createReadStream, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { pipeline } from 'node:stream/promises';

export const maxBytes = 2147483648;
const config = join(homedir(), '.config/hilbert-vault');
const source = join(homedir(), '.local/state/second-brain/memory.sqlite');
const tables = new Set(['sb_items', 'sb_vectors', 'sb_fts', 'sb_fts_data', 'sb_fts_idx',
  'sb_fts_docsize', 'sb_fts_config']);
const auxiliary = ['sb_legacy_heads', 'sb_edges', 'sb_mentions', 'sb_entities'];

function requireOK(ok, reason) {
  if (!ok) throw new Error(reason);
}
function credential(path) {
  const st = lstatSync(path);
  requireOK(st.isFile() && st.uid === process.getuid() && (st.mode & 0o777) === 0o600 && st.size <= 4096, 'credential');
  return readFileSync(path);
}
function save(path, data) {
  writeFileSync(path, data, { flag: 'wx', mode: 0o600, flush: true });
}
export function testKeys(dir) {
  mkdirSync(dir, { mode: 0o700 });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  save(join(dir, 'worker.key'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
  save(join(dir, 'worker.pub'), publicKey.export({ type: 'spki', format: 'pem' }));
}

function sanitize(path) {
  const db = new DatabaseSync(path);
  try {
    const scalar = sql => Object.values(db.prepare(sql).get())[0];
    requireOK(scalar('PRAGMA user_version') === 4, 'schema');
    const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r => r.name);
    requireOK(names.every(n => tables.has(n) || auxiliary.includes(n) || n.startsWith('sqlite_')), 'unknown table');
    const fts = scalar("SELECT sql FROM sqlite_schema WHERE name='sb_fts'");
    requireOK(/using\s+fts5\s*\(/i.test(fts) && /\bcontent\s*=\s*['"]?sb_items\b/i.test(fts), 'fts5');
    requireOK(scalar('PRAGMA journal_mode=DELETE') === 'delete', 'journal');
    db.exec('PRAGMA secure_delete=ON; BEGIN IMMEDIATE; DROP TRIGGER IF EXISTS sb_no_delete; DELETE FROM sb_vectors');
    // ANALYZE may have sampled private indexed values too.
    for (const table of [...auxiliary, 'sqlite_stat1', 'sqlite_stat4']) {
      if (names.includes(table)) db.exec(`DELETE FROM ${table}`);
    }
    // These worker lookup indexes add random I/O to integrity_check and are
    // unused by the hub's FTS rowid join. Keep the table and UNIQUE constraint.
    db.exec(`DROP INDEX IF EXISTS sb_scope; DROP INDEX IF EXISTS sb_claims;
      DROP INDEX IF EXISTS sb_source_time;`);
    // External-content FTS5 keeps terms even after base-row deletion. Rebuild only here.
    db.exec(`DELETE FROM sb_items WHERE project IS NOT 'shared' OR visibility IS NOT 'public';
      INSERT INTO sb_fts(sb_fts) VALUES('rebuild'); COMMIT; VACUUM;
      INSERT INTO sb_fts(sb_fts,rank) VALUES('integrity-check',1)`);
    requireOK(scalar('PRAGMA integrity_check') === 'ok', 'integrity');
    requireOK(!scalar(`SELECT EXISTS(SELECT 1 FROM sb_items WHERE project IS NOT 'shared' OR visibility IS NOT 'public')
      OR EXISTS(SELECT 1 FROM sb_vectors)`), 'scope');
    const hit = db.prepare(`SELECT bm25(sb_fts) score FROM sb_fts JOIN sb_items i ON i.rowid=sb_fts.rowid
      WHERE sb_fts MATCH ? ORDER BY score,i.rowid LIMIT 1`).get('Hilbert');
    requireOK(Number.isFinite(hit?.score), 'probe');
  } finally {
    db.close();
  }
  for (const suffix of ['-wal', '-shm', '-journal']) {
    requireOK(!statSync(path + suffix, { throwIfNoEntry: false }), 'sidecar');
  }
}

export async function exportSnapshot({ source: input = source, out, key = join(config, 'worker.key') }) {
  const privateKey = createPrivateKey(credential(key));
  requireOK(privateKey.asymmetricKeyType === 'ed25519', 'key');
  const der = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const created = new Date().toISOString();
  mkdirSync(out, { mode: 0o700 }); // Never reuse a destination, including a link to the source.
  try {
    const path = join(out, 'vault.sqlite');
    const live = new DatabaseSync(realpathSync(input), { readOnly: true });
    try {
      await backup(live, path, { rate: 1024 });
    } finally {
      live.close();
    }
    chmodSync(path, 0o600);
    sanitize(path);
    const bytes = checkedSize(statSync(path).size);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    // Canonical payload: sorted ASCII keys, compact UTF-8 JSON. See protocol.Payload.
    const payload = {
      bytes, created_at: created, fts_version: 'fts5', generation: created.replace(/[-:.]/g, ''),
      key_id: createHash('sha256').update(der).digest('hex'), schema_version: 4,
      sha256: hash.digest('hex'), source_id: 'second-brain/shared',
    };
    const signature = sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64');
    const manifest = { ...payload, signature };
    save(join(out, 'manifest.json'), JSON.stringify(manifest));
    return manifest;
  } catch (error) {
    rmSync(out, { recursive: true, force: true });
    throw error;
  }
}

export function checkedSize(bytes) {
  requireOK(Number.isSafeInteger(bytes) && bytes > 0 && bytes <= maxBytes, 'size');
  return bytes;
}

export async function send(dir, tokenFile = join(config, 'transfer.token'), output = process.stdout) {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  const file = join(dir, 'vault.sqlite');
  const st = lstatSync(file);
  requireOK(st.isFile() && checkedSize(st.size) === manifest.bytes, 'size');
  const token = credential(tokenFile).toString('utf8').trim();
  requireOK(token.length >= 32, 'token');
  const json = Buffer.from(JSON.stringify({ ...manifest, request_id: randomUUID(), token }));
  requireOK(json.length <= 4096, 'frame');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(json.length);
  output.write(header);
  output.write(json);
  await pipeline(createReadStream(file, { highWaterMark: 256 * 1024 }), output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.umask(0o077);
  try {
    const { values } = parseArgs({ options: Object.fromEntries(
      ['source', 'out', 'key', 'test-keys', 'send', 'token-file'].map(k => [k, { type: 'string' }])) });
    if (values['test-keys']) testKeys(values['test-keys']);
    else if (values.send) await send(values.send, values['token-file']);
    else console.log(JSON.stringify(await exportSnapshot(values)));
  } catch {
    console.error('snapshot operation failed');
    process.exitCode = 1;
  }
}
