#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSchemaSnapshot } from './schema-snapshot.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE = path.join(ROOT, 'src', 'umem');
const CANONICAL = path.join(CORE, 'schema.sql');
const OWNERS = path.join(ROOT, 'docs', 'schema-owners.md');
const REGISTRY = path.join(ROOT, 'scripts', 'migration-registry.json');
const STORE = path.join(CORE, 'store.js');
const FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'schema.expected.json');
const argv = process.argv.slice(2);
const args = new Set(argv);
const argValue = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};

function usage() {
  console.error(
    'Usage: node scripts/schema-check.mjs [--assert-single-sql] [--manifest] [--migration-order] ' +
    '[--snapshot] [--column-owners] [--actual <file> --expected <file>]'
  );
}
function fail(errors, message) { errors.push(message); }
function read(file) { return fs.readFileSync(file, 'utf8'); }
function ensureFile(errors, file, label) {
  if (!fs.existsSync(file)) { fail(errors, `missing ${label}: ${path.relative(ROOT, file)}`); return false; }
  return true;
}
function allFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) allFiles(full, predicate, out);
    else if (predicate(full)) out.push(full);
  }
  return out;
}
function parseCoreObjects(sql) {
  const names = new Set();
  for (const match of sql.matchAll(/CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)/gi)) {
    names.add(match[1]);
  }
  return [...names].sort();
}
function parseOwnerNames(markdown) {
  const names = new Set();
  for (const line of markdown.split(/\r?\n/)) {
    const m = line.match(/^\|\s*([A-Za-z_][A-Za-z0-9_]*)\s*\|/);
    if (m && m[1] !== 'table') names.add(m[1]);
  }
  return names;
}
function sourceMigrationIds(source) {
  return [...source.matchAll(/id:\s*'([^']+)'/g)].map((m) => m[1]);
}
/** 解析 `## 列级 owner` 下的 | table | column | owner | 表。 */
function parseColumnOwners(markdown) {
  const owners = new Map();
  let inSection = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^#{1,6}\s*列级\s*owner/i.test(line)) { inSection = true; continue; }
    if (inSection && /^#{1,6}\s/.test(line)) break;
    if (!inSection) continue;
    const cells = line.split('|').map((cell) => cell.trim());
    if (cells.length < 5) continue;
    const [, table, column, owner] = cells;
    if (table === 'table' || column === 'column') continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table ?? '') || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(column ?? '')) continue;
    owners.set(`${table}.${column}`, owner);
  }
  return owners;
}
function readSnapshot(file) {
  return JSON.parse(read(file));
}
function snapshotRows(snapshot) {
  const columns = [];
  for (const table of snapshot.tables ?? []) {
    for (const column of table.columns ?? []) columns.push(`${table.name}.${column.name}`);
  }
  return { columns, tables: (snapshot.tables ?? []).map((table) => table.name) };
}

if (
  !args.has('--assert-single-sql')
  && !args.has('--manifest')
  && !args.has('--migration-order')
  && !args.has('--snapshot')
  && !args.has('--column-owners')
  && !args.has('--actual')
) {
  usage();
  process.exitCode = 2;
} else {
  const errors = [];
  let snapshot = null;
  if (args.has('--assert-single-sql')) {
    if (ensureFile(errors, CANONICAL, 'canonical schema')) {
      const coreSql = allFiles(CORE, (f) => f.toLowerCase().endsWith('.sql'));
      const unexpected = coreSql.filter((f) => path.resolve(f) !== path.resolve(CANONICAL));
      for (const file of unexpected) fail(errors, `unexpected SQL under src/umem: ${path.relative(ROOT, file)}`);
      const allSql = allFiles(path.join(ROOT, 'src'), (f) => f.toLowerCase().endsWith('.sql'));
      const allowed = new Set([path.resolve(CANONICAL), path.resolve(path.join(ROOT, 'src', 'memory', 'schema.sql'))]);
      for (const file of allSql) {
        if (!allowed.has(path.resolve(file))) fail(errors, `unexpected SQL under src: ${path.relative(ROOT, file)}`);
      }
    }
  }
  if (args.has('--manifest')) {
    if (ensureFile(errors, CANONICAL, 'canonical schema') && ensureFile(errors, OWNERS, 'schema owner registry')) {
      const objects = parseCoreObjects(read(CANONICAL));
      const owners = parseOwnerNames(read(OWNERS));
      for (const object of objects) if (!owners.has(object)) fail(errors, `schema object has no owner: ${object}`);
      for (const owner of owners) if (!objects.includes(owner)) fail(errors, `owner registry has stale object: ${owner}`);
    }
  }
  if (args.has('--snapshot') || args.has('--actual')) {
    try {
      snapshot = args.has('--actual') ? readSnapshot(path.resolve(argValue('--actual'))) : createSchemaSnapshot();
      const expectedPath = path.resolve(argValue('--expected') ?? FIXTURE);
      if (!fs.existsSync(expectedPath)) {
        fail(errors, `missing schema fixture: ${path.relative(ROOT, expectedPath)}`);
      } else {
        const expected = readSnapshot(expectedPath);
        if (JSON.stringify(snapshot) !== JSON.stringify(expected)) {
          const actualRows = snapshotRows(snapshot);
          const expectedRows = snapshotRows(expected);
          for (const table of actualRows.tables) if (!expectedRows.tables.includes(table)) fail(errors, `fixture missing table: ${table}`);
          for (const table of expectedRows.tables) if (!actualRows.tables.includes(table)) fail(errors, `fixture has stale table: ${table}`);
          for (const column of actualRows.columns) if (!expectedRows.columns.includes(column)) fail(errors, `fixture missing column: ${column}`);
          for (const column of expectedRows.columns) if (!actualRows.columns.includes(column)) fail(errors, `fixture has stale column: ${column}`);
          if (snapshot.schemaHash !== expected.schemaHash) fail(errors, 'schema snapshot hash mismatch (schema.sql changed without fixture update)');
        }
      }
    } catch (error) {
      fail(errors, `schema snapshot failed: ${error.message}`);
    }
  }
  if (args.has('--column-owners')) {
    try {
      if (!snapshot) snapshot = createSchemaSnapshot();
      if (ensureFile(errors, OWNERS, 'schema column owner registry')) {
        const owners = parseColumnOwners(read(OWNERS));
        const { columns } = snapshotRows(snapshot);
        for (const key of columns) if (!owners.has(key)) fail(errors, `schema column has no owner: ${key}`);
        for (const key of owners.keys()) if (!columns.includes(key)) fail(errors, `column owner registry has stale column: ${key}`);
      }
    } catch (error) {
      fail(errors, `column owner check failed: ${error.message}`);
    }
  }
  if (args.has('--migration-order')) {
    if (ensureFile(errors, REGISTRY, 'migration registry') && ensureFile(errors, STORE, 'store')) {
      let registry;
      try { registry = JSON.parse(read(REGISTRY)); } catch (error) { fail(errors, `invalid migration registry: ${error.message}`); registry = null; }
      if (registry) {
        const expected = registry.migrations ?? [];
        const ids = expected.map((m) => m.id);
        if (new Set(ids).size !== ids.length) fail(errors, 'migration registry contains duplicate ids');
        const actual = sourceMigrationIds(read(STORE));
        const actualKnown = actual.filter((id) => ids.includes(id));
        if (actualKnown.join('\0') !== ids.join('\0')) fail(errors, `migration order mismatch: source=[${actual.join(', ')}], registry=[${ids.join(', ')}]`);
        for (const migration of expected) {
          for (const dependency of migration.dependsOn ?? []) {
            if (!ids.includes(dependency)) fail(errors, `${migration.id} depends on unknown migration ${dependency}`);
            else if (ids.indexOf(dependency) >= ids.indexOf(migration.id)) fail(errors, `${migration.id} depends on later migration ${dependency}`);
          }
        }
      }
    }
  }
  if (errors.length) {
    for (const error of errors) console.error(`FAIL ${error}`);
    process.exitCode = 1;
  } else {
    console.log('PASS schema canonical/owner/migration checks');
  }
}
