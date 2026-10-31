#!/usr/bin/env node
// schema-snapshot —— 在临时库里执行 canonical schema.sql，导出可比较的结构快照。
//
// 用途（计划书 §24.3）：
//   node scripts/schema-snapshot.mjs --out tests/fixtures/schema.expected.json
//   node scripts/schema-check.mjs --snapshot
//
// 快照只描述「schema.sql 的最终形态」，不运行 store 的运行时迁移，
// 因此不会混入迁移创建的唯一索引等运行期对象。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CANONICAL = path.join(ROOT, 'src', 'umem', 'schema.sql');

const FTS_SHADOW_SUFFIXES = [
  '_data', '_idx', '_content', '_docsize', '_config', '_segments', '_segdir', '_stat',
];

function isFtsShadow(name) {
  return FTS_SHADOW_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function normalizeDefault(value) {
  if (value === null || value === undefined) return null;
  return String(value);
}

function readSchema() {
  return fs.readFileSync(CANONICAL, 'utf8');
}

/**
 * @returns {{schemaHash:string, tables:object[], indexes:object[]}}
 */
export function createSchemaSnapshot() {
  const sql = readSchema();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-schema-'));
  const dbPath = path.join(dir, 'schema.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(sql);
    const objects = db
      .prepare(
        `SELECT type, name, tbl_name, sql FROM sqlite_master
          WHERE name NOT LIKE 'sqlite_%'
            AND type IN ('table', 'index', 'view', 'trigger')
          ORDER BY type, name`
      )
      .all();

    const tables = [];
    for (const object of objects) {
      if (object.type !== 'table') continue;
      if (isFtsShadow(object.name)) continue;
      const quote = `"${String(object.name).replaceAll('"', '""')}"`;
      const columns = db.prepare(`PRAGMA table_info(${quote})`).all().map((column) => ({
        name: column.name,
        type: column.type,
        notNull: Boolean(column.notnull),
        defaultValue: normalizeDefault(column.dflt_value),
        primaryKey: Number(column.pk) || 0,
      }));
      const foreignKeys = db.prepare(`PRAGMA foreign_key_list(${quote})`).all().map((fk) => ({
        table: fk.table,
        from: fk.from,
        to: fk.to,
        onUpdate: fk.on_update,
        onDelete: fk.on_delete,
      }));
      tables.push({
        name: object.name,
        sql: object.sql ?? null,
        columns,
        foreignKeys,
      });
    }

    const indexes = objects
      .filter((object) => object.type === 'index' && !isFtsShadow(object.name))
      .map((object) => ({ name: object.name, table: object.tbl_name, sql: object.sql ?? null }));

    return {
      schemaHash: crypto.createHash('sha256').update(sql).digest('hex'),
      tables: tables.sort((a, b) => a.name.localeCompare(b.name)),
      indexes: indexes.sort((a, b) => a.name.localeCompare(b.name)),
    };
  } finally {
    try { db.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function serialize(snapshot) {
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') out.out = argv[++i];
    else if (argv[i] === '--check') out.check = true;
  }
  return out;
}

function isDirectRun() {
  return process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

if (isDirectRun()) {
  const args = parseArgs(process.argv.slice(2));
  const actual = createSchemaSnapshot();
  const text = serialize(actual);
  if (args.out) {
    const target = path.resolve(args.out);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, 'utf8');
    console.log(`WROTE ${path.relative(ROOT, target)} (${actual.tables.length} tables, ${actual.indexes.length} indexes)`);
  } else if (args.check) {
    const expectedPath = path.join(ROOT, 'tests', 'fixtures', 'schema.expected.json');
    const expected = fs.existsSync(expectedPath) ? fs.readFileSync(expectedPath, 'utf8') : '';
    if (expected !== text) {
      console.error(`FAIL schema snapshot differs from ${path.relative(ROOT, expectedPath)}`);
      process.exitCode = 1;
    } else {
      console.log('PASS schema snapshot');
    }
  } else {
    process.stdout.write(text);
  }
}
