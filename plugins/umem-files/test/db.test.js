import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  applySchema,
  assertCapabilities,
  openDatabase,
  schemaSql,
} from '../src/db.js';

function fakeDb({ version, failCreate = null }) {
  const calls = { prepare: [], exec: [] };
  return {
    calls,
    prepare(sql) {
      calls.prepare.push(sql);
      return {
        get() {
          if (/sqlite_version\(\)/.test(sql)) return { version };
          throw new Error(`unexpected probe query: ${sql}`);
        },
      };
    },
    exec(sql) {
      calls.exec.push(sql);
      if (failCreate && /CREATE VIRTUAL TABLE/.test(sql)) {
        throw new Error(failCreate);
      }
    },
  };
}

test('assertCapabilities probes both FTS5 options actually used by the schema', () => {
  const db = fakeDb({ version: '3.53.4' });
  assert.doesNotThrow(() => assertCapabilities(db));

  const create = db.calls.exec.find((sql) => /CREATE VIRTUAL TABLE/.test(sql));
  assert.ok(create, 'capability probe must create a temporary FTS5 table');
  assert.match(create, /contentless_delete\s*=\s*1/);
  assert.match(create, /contentless_unindexed\s*=\s*1/);
  assert.ok(db.calls.exec.some((sql) => /SAVEPOINT/.test(sql)), 'probe must use a savepoint');
  assert.ok(db.calls.exec.some((sql) => /ROLLBACK TO/.test(sql)), 'probe must be rolled back');
  assert.ok(db.calls.exec.some((sql) => /RELEASE/.test(sql)), 'probe savepoint must be released');
});

test('old SQLite with a missing capability reports the real >= 3.47 requirement', () => {
  const db = fakeDb({
    version: '3.46.1',
    failCreate: 'unrecognized option: contentless_unindexed',
  });

  assert.throws(
    () => assertCapabilities(db),
    (error) => {
      assert.match(error.message, /SQLite 3\.46\.1 is too old/);
      assert.match(error.message, /SQLite >= 3\.47/);
      assert.match(error.message, /contentless_delete/);
      assert.match(error.message, /contentless_unindexed/);
      assert.match(error.message, /unrecognized option: contentless_unindexed/);
      return true;
    },
  );
});

test('a new version string does not mask a missing FTS5 feature', () => {
  const db = fakeDb({ version: '3.53.4', failCreate: 'no such module: fts5' });

  assert.throws(
    () => assertCapabilities(db),
    (error) => {
      assert.match(error.message, /SQLite 3\.53\.4 lacks required FTS5 support/);
      assert.match(error.message, /contentless_delete \+ contentless_unindexed/);
      assert.match(error.message, /no such module: fts5/);
      return true;
    },
  );
});

test('the feature probe is authoritative rather than the version string alone', () => {
  // A backported build without the nominal version still passes when both
  // schema features really work; this avoids falsely rejecting a capable build.
  const db = fakeDb({ version: '3.46.0' });
  assert.doesNotThrow(() => assertCapabilities(db));
});

test('a real SQLite connection satisfies the probe, applies the schema, and leaves no probe table', () => {
  const db = openDatabase(':memory:');
  try {
    assert.doesNotThrow(() => assertCapabilities(db));
    assert.doesNotThrow(() => assertCapabilities(db));
    const leftovers = db.prepare(
      "SELECT name FROM sqlite_temp_master WHERE name LIKE '__umem_files_capability_probe%'"
    ).all();
    assert.deepEqual(leftovers, []);

    assert.match(schemaSql(), /contentless_delete\s*=\s*1/);
    assert.match(schemaSql(), /contentless_unindexed\s*=\s*1/);
    assert.doesNotThrow(() => applySchema(db));

    db.prepare(
      'INSERT INTO file_chunk_fts(rowid, chunk_id, indexed_text) VALUES (1, ?, ?)'
    ).run('synthetic-chunk', 'synthetic token');
    assert.equal(
      db.prepare('SELECT COUNT(*) AS count FROM file_chunk_fts WHERE file_chunk_fts MATCH ?')
        .get('synthetic').count,
      1,
    );
    assert.doesNotThrow(() => db.prepare('DELETE FROM file_chunk_fts WHERE rowid = 1').run());
  } finally {
    db.close();
  }
});

test('openDatabase defaults to an in-memory database', () => {
  const db = openDatabase();
  try {
    assert.ok(db instanceof DatabaseSync);
    assert.equal(db.prepare('SELECT sqlite_version() AS version').get().version.length > 0, true);
  } finally {
    db.close();
  }
});
