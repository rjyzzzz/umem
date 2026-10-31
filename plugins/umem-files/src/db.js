import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

const REQUIRED_SQLITE_VERSION = '3.47';
const FTS5_PROBE_TABLE = '__umem_files_capability_probe';
const FTS5_PROBE_SAVEPOINT = '__umem_files_capability_savepoint';
const FTS5_PROBE_SQL = `CREATE VIRTUAL TABLE temp.${FTS5_PROBE_TABLE} USING fts5(
  chunk_id UNINDEXED,
  indexed_text,
  content = '',
  contentless_delete = 1,
  contentless_unindexed = 1
)`;

export function openDatabase(dbPath = ':memory:') {
  return new DatabaseSync(dbPath);
}

export function schemaSql() {
  return readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
}

function isAtLeast(version, major, minor) {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  if (!match) return false;
  const actualMajor = Number(match[1]);
  const actualMinor = Number(match[2]);
  return actualMajor > major || (actualMajor === major && actualMinor >= minor);
}

/**
 * Probe the exact FTS5 features used by `schema.sql`: `contentless_delete` and
 * `contentless_unindexed`, including the `UNINDEXED` column shape. The probe runs
 * inside a savepoint and is rolled back immediately, so neither the virtual table
 * nor its shadow tables survive; it never touches business tables or data.
 *
 * A version string alone is not enough because SQLite builds and backports can
 * differ. The feature probe is authoritative: an older build that happens to
 * provide both options is accepted, while a nominally new build that lacks one
 * fails with a clear error. The error still states the required baseline
 * (SQLite >= 3.47, where both options are available).
 */
export function assertCapabilities(db) {
  const row = db.prepare('SELECT sqlite_version() AS version').get();
  const version = String(row?.version ?? 'unknown');
  const tooOld = !isAtLeast(version, 3, 47);

  let probeError = null;
  let savepointStarted = false;
  try {
    db.exec(`SAVEPOINT ${FTS5_PROBE_SAVEPOINT}`);
    savepointStarted = true;
    db.exec(FTS5_PROBE_SQL);
  } catch (error) {
    probeError = error;
  } finally {
    if (savepointStarted) {
      try {
        db.exec(`ROLLBACK TO ${FTS5_PROBE_SAVEPOINT}`);
      } catch {
        // Preserve the probe error; a rollback failure must not hide it.
      }
      try {
        db.exec(`RELEASE ${FTS5_PROBE_SAVEPOINT}`);
      } catch {
        // Releasing a savepoint is best-effort. The connection will discard any
        // remaining transaction state when it is closed.
      }
    }
  }

  if (probeError) {
    const detail = probeError?.message ? `: ${probeError.message}` : '';
    if (tooOld) {
      throw new Error(
        `SQLite ${version} is too old; umem-files requires SQLite >= ${REQUIRED_SQLITE_VERSION} `
        + `with FTS5 contentless_delete and contentless_unindexed${detail}`,
      );
    }
    throw new Error(
      `SQLite ${version} lacks required FTS5 support `
      + `(contentless_delete + contentless_unindexed)${detail}`,
    );
  }
}

export function applySchema(db) {
  db.exec(schemaSql());
  return db;
}
