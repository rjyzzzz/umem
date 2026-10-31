#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/umem/store.js';

function usage() {
  console.error('Usage: node scripts/migration-rehearsal.mjs --db <source.db> --out <new-output-dir>');
}
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--db' || argv[i] === '--out') out[argv[i].slice(2)] = argv[++i];
  }
  return out;
}
function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function copyBundle(source, outputDir) {
  const base = path.basename(source);
  const replica = path.join(outputDir, base);
  for (const suffix of ['', '-wal', '-shm']) {
    const from = `${source}${suffix}`;
    if (fs.existsSync(from)) fs.copyFileSync(from, `${replica}${suffix}`);
  }
  return replica;
}
function scalar(db, sql) {
  return Number(db.prepare(sql).get()?.n ?? 0);
}
function snapshot(db) {
  const tables = [
    'memory', 'memory_fts', 'audit', 'schema_migration', 'migration_report',
    'person', 'worldbook_entry', 'worldbook_injection',
  ];
  const counts = {};
  for (const table of tables) {
    try { counts[table] = scalar(db, `SELECT COUNT(*) AS n FROM ${table}`); }
    catch { counts[table] = null; }
  }
  let memoryIds = [];
  let ftsIds = [];
  try { memoryIds = db.prepare("SELECT id FROM memory WHERE status <> 'deleted' ORDER BY id").all().map((row) => Number(row.id)); } catch {}
  try { ftsIds = db.prepare('SELECT rowid FROM memory_fts ORDER BY rowid').all().map((row) => Number(row.rowid)); } catch {}
  const same = memoryIds.length === ftsIds.length && memoryIds.every((id, i) => id === ftsIds[i]);
  return { counts, fts: { memoryIds, ftsIds, nonDeletedEqual: same } };
}
function closeQuietly(db) { try { db?.close(); } catch {} }

const args = parseArgs(process.argv.slice(2));
if (!args.db || !args.out) {
  usage();
  process.exitCode = 2;
} else {
  const source = path.resolve(args.db);
  const outputDir = path.resolve(args.out);
  const reportPath = path.join(outputDir, 'rehearsal-report.json');
  const report = {
    ok: false,
    source,
    outputDir,
    sourceFiles: [],
    before: null,
    after: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
  let store;
  try {
    if (!fs.existsSync(source)) throw new Error(`source database does not exist: ${source}`);
    if (fs.existsSync(outputDir) && fs.readdirSync(outputDir).length > 0) throw new Error(`output directory is not empty: ${outputDir}`);
    fs.mkdirSync(outputDir, { recursive: true });
    const replica = copyBundle(source, outputDir);
    report.replica = replica;
    for (const suffix of ['', '-wal', '-shm']) {
      const file = `${replica}${suffix}`;
      if (fs.existsSync(file)) report.sourceFiles.push({ file: path.basename(file), bytes: fs.statSync(file).size, sha256: sha256(file) });
    }
    const beforeDb = new DatabaseSync(replica);
    report.before = snapshot(beforeDb);
    closeQuietly(beforeDb);

    store = new Store({ dbPath: replica });
    store.init();
    report.after = snapshot(store.db);
    report.migrations = store.db.prepare('SELECT id, applied_at FROM schema_migration ORDER BY rowid').all();
    const firstCounts = JSON.stringify(report.after.counts);
    const firstMigrationIds = report.migrations.map((row) => row.id);
    closeQuietly(store.db);
    store = null;

    // 在同一个副本上再 init 一次，确认迁移 id 和数据计数不会重复增长。
    const repeatStore = new Store({ dbPath: replica });
    repeatStore.init();
    report.repeat = snapshot(repeatStore.db);
    report.repeatMigrations = repeatStore.db.prepare('SELECT id, applied_at FROM schema_migration ORDER BY rowid').all();
    const repeatCounts = JSON.stringify(report.repeat.counts);
    const repeatMigrationIds = report.repeatMigrations.map((row) => row.id);
    report.idempotent = firstCounts === repeatCounts
      && firstMigrationIds.join('\\0') === repeatMigrationIds.join('\\0');
    closeQuietly(repeatStore.db);

    report.ok = Boolean(report.after.fts.nonDeletedEqual && report.repeat.fts.nonDeletedEqual && report.idempotent);
    if (!report.ok) throw new Error('post-migration FTS or repeat-init idempotency check failed');
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
  } finally {
    closeQuietly(store?.db);
    report.finishedAt = new Date().toISOString();
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify({ ok: report.ok, report: reportPath, error: report.error }, null, 2));
  if (!report.ok) process.exitCode = 1;
}

