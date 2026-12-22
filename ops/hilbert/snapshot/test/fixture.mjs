import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { exportSnapshot, testKeys } from '../export-snapshot.mjs';

export function fixture(file) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA user_version=4; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE sb_items(rowid INTEGER PRIMARY KEY,id TEXT UNIQUE,project TEXT,visibility TEXT,title TEXT,text TEXT,search_context TEXT);
    CREATE VIRTUAL TABLE sb_fts USING fts5(title, search_context, text, content=sb_items, content_rowid=rowid);
    CREATE TRIGGER sb_index AFTER INSERT ON sb_items BEGIN
      INSERT INTO sb_fts(rowid,title,search_context,text) VALUES(new.rowid,new.title,new.search_context,new.text); END;
    CREATE TRIGGER sb_no_delete BEFORE DELETE ON sb_items BEGIN SELECT RAISE(ABORT,'IMMUTABLE_ITEM'); END;
    CREATE TABLE sb_vectors(item TEXT REFERENCES sb_items(id),vector BLOB);
    CREATE TABLE sb_entities(id TEXT); CREATE TABLE sb_mentions(item TEXT REFERENCES sb_items(id));
    CREATE TABLE sb_edges(src TEXT REFERENCES sb_items(id)); CREATE TABLE sb_legacy_heads(item TEXT REFERENCES sb_items(id));
    INSERT INTO sb_items VALUES(1,'one','other','public','projectsecret','hidden','hidden');
    INSERT INTO sb_items VALUES(2,'two','shared','private','visibilitysecret','hidden','hidden');
    INSERT INTO sb_entities VALUES('entitysecret'); INSERT INTO sb_mentions VALUES('one');
    INSERT INTO sb_edges VALUES('two'); INSERT INTO sb_legacy_heads VALUES('two');
    INSERT INTO sb_vectors VALUES('one',zeroblob(262144));
    PRAGMA wal_checkpoint(TRUNCATE);
    INSERT INTO sb_items VALUES(3,'three','shared','public','Hilbert','walonly','ok');
    INSERT INTO sb_vectors VALUES('three',zeroblob(262144));`);
  return db;
}

if (process.argv[2] === '--fixture') {
  const dir = process.argv[3];
  const keyDir = join(dir, '.config/hilbert-vault');
  testKeys(keyDir);
  const source = join(dir, 'live.sqlite');
  const db = fixture(source);
  try {
    await exportSnapshot({ out: join(dir, 'image'), key: join(keyDir, 'worker.key'), source });
  } finally {
    db.close();
  }
}
