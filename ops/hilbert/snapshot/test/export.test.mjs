import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes, verify } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { checkedSize, exportSnapshot, maxBytes, send, testKeys } from '../export-snapshot.mjs';
import { fixture } from './fixture.mjs';

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'vault-'));
  t.after(() => rmSync(home, { recursive: true }));
  const keys = join(home, 'keys');
  testKeys(keys);
  const source = join(home, 'memory.sqlite');
  const db = fixture(source);
  t.after(() => db.close());
  return { db, keys, options: { source, out: join(home, 'image'), key: join(keys, 'worker.key') } };
}

test('online export includes committed WAL; staged scope, FTS, vectors and signature', async t => {
  const { db, keys, options } = setup(t);
  const { source, out } = options;
  const wal = readFileSync(source + '-wal');
  assert.ok(wal.length > 32);
  const before = readFileSync(source);
  const manifest = await exportSnapshot(options);
  assert.deepEqual(readFileSync(source), before);
  assert.deepEqual(readFileSync(source + '-wal'), wal);
  assert.equal(db.prepare('SELECT count(*) n FROM sb_items').get().n, 3);
  assert.equal(db.prepare('SELECT count(*) n FROM sb_vectors').get().n, 2);
  assert.throws(() => db.exec('DELETE FROM sb_items'), /IMMUTABLE_ITEM/);
  assert.deepEqual(readdirSync(out).sort(), ['manifest.json', 'vault.sqlite']);
  const path = join(out, 'vault.sqlite');
  const copy = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(copy.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
    assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(copy.prepare('SELECT count(*) n FROM sb_items').get().n, 1);
    assert.equal(copy.prepare("SELECT rowid FROM sb_fts WHERE sb_fts MATCH 'walonly'").get().rowid, 3);
    assert.equal(copy.prepare("SELECT rowid FROM sb_fts WHERE sb_fts MATCH 'projectsecret OR visibilitysecret'").get(), undefined);
    for (const name of ['sb_vectors', 'sb_entities', 'sb_mentions', 'sb_edges', 'sb_legacy_heads']) {
      assert.equal(copy.prepare(`SELECT count(*) n FROM ${name}`).get().n, 0);
    }
  } finally { copy.close(); }
  const bytes = readFileSync(path);
  for (const word of ['projectsecret', 'visibilitysecret', 'entitysecret']) assert.ok(!bytes.includes(word));
  assert.equal(bytes.length, manifest.bytes);
  assert.ok(bytes.length < statSync(source).size);
  assert.equal(manifest.sha256, createHash('sha256').update(bytes).digest('hex'));
  const { signature, ...payload } = JSON.parse(readFileSync(join(out, 'manifest.json')));
  const valid = data => verify(null, Buffer.from(JSON.stringify(data)), readFileSync(join(keys, 'worker.pub')), Buffer.from(signature, 'base64'));
  assert.ok(valid(payload));
  assert.ok(!valid({ ...payload, bytes: payload.bytes + 1 }));
  const token = randomBytes(32).toString('hex');
  const file = join(keys, 'transfer.token');
  writeFileSync(file, token, { mode: 0o600 });
  const sink = new PassThrough();
  const chunks = [];
  sink.on('data', chunk => chunks.push(chunk));
  await send(out, file, sink);
  const wire = Buffer.concat(chunks);
  const n = wire.readUInt32BE();
  assert.ok(n > 0 && n <= 4096);
  const header = JSON.parse(wire.subarray(4, n + 4));
  assert.equal(header.token, token);
  assert.match(header.request_id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(wire.subarray(4 + n), bytes);
  assert.equal(maxBytes, 2147483648);
  assert.equal(checkedSize(maxBytes), maxBytes);
  for (const size of [0, -1, maxBytes + 1]) assert.throws(() => checkedSize(size), /size/);
  truncateSync(path, maxBytes + 1);
  await assert.rejects(send(out, file, sink), /size/);
});

for (const [reason, sql] of [
  ['probe', "DELETE FROM sb_vectors; DROP TRIGGER sb_no_delete; DELETE FROM sb_items WHERE id='three'"],
  ['schema', 'PRAGMA user_version=5'], ['unknown table', 'CREATE TABLE private_notes(value TEXT)'],
  ['fts', 'DROP TABLE sb_fts'],
]) test(`fails closed and cleans staging: ${reason}`, async t => {
  const { db, options } = setup(t);
  db.exec(sql);
  await assert.rejects(exportSnapshot(options));
  assert.ok(!existsSync(options.out));
});

test('no destination reuse or permissive signing key', async t => {
  const { options } = setup(t);
  await assert.rejects(exportSnapshot({ ...options, out: options.source }), /EEXIST/);
  chmodSync(options.key, 0o644);
  await assert.rejects(exportSnapshot(options), /credential/);
});
