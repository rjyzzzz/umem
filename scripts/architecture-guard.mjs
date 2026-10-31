#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const CORE_LEGACY = new Set([
  'src/umem/store.js',
  'src/umem/server.js',
  'src/umem/cli.js',
  'src/umem/migrate.js',
]);

function allFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) allFiles(full, out);
    else if (/\.(?:js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}
function rel(file) { return path.relative(ROOT, file).replaceAll(path.sep, '/'); }
function starts(file, prefix) { return file === prefix || file.startsWith(prefix); }
function isTest(file) { return file.endsWith('.test.js') || file.includes('/tests/'); }
function resolveImport(file, specifier) {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(file), specifier);
  const candidates = [base, `${base}.js`, `${base}.mjs`, path.join(base, 'index.js'), path.join(base, 'index.mjs')];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}
function imports(line) {
  const found = [];
  for (const m of line.matchAll(/(?:from\s*|import\s*\()(['"])([^'"]+)\1/g)) found.push(m[2]);
  return found;
}

export function runArchitectureGuard({ root = ROOT } = {}) {
  const src = path.join(root, 'src');
  const files = allFiles(src);
  const errors = [];
  const waivers = [];
  const hit = (rule, file, lineNo, line, reason = '') => {
    const allow = line.match(new RegExp(`arch-allow:\\s*${rule}(?:\\s*[—-]\\s*(.+))?`));
    if (allow && allow[1]?.trim()) {
      waivers.push(`${rel(file)}:${lineNo} ${rule} — ${allow[1].trim()}`);
      return;
    }
    errors.push(`${rule} ${rel(file)}:${lineNo}: ${line.trim()}`);
  };

  for (const file of files) {
    const fileRel = rel(file);
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const lineNo = i + 1;
      for (const specifier of imports(line)) {
        const target = resolveImport(file, specifier);
        const targetRel = target ? rel(target) : '';
        if (starts(fileRel, 'src/shared/') && /^(src\/(?:umem|collect|extract|memory|bridge)\/)/.test(targetRel)) {
          hit('shared-leaf', file, lineNo, line);
        }
        if (starts(fileRel, 'src/umem/domain/') && (specifier.startsWith('node:sqlite') || specifier.startsWith('node:http') || /src\/umem\/(?:storage|service|http)\//.test(targetRel))) {
          hit('domain-pure', file, lineNo, line);
        }
        if (starts(fileRel, 'src/collect/') || starts(fileRel, 'src/extract/') || starts(fileRel, 'src/memory/') || starts(fileRel, 'src/bridge/')) {
          if (starts(targetRel, 'src/umem/')) hit('periphery-no-core', file, lineNo, line);
        }
        if ((starts(fileRel, 'src/umem/entry/') || starts(fileRel, 'src/umem/http/')) && starts(targetRel, 'src/umem/storage/')) {
          hit('entry-only-svc', file, lineNo, line);
        }
      }
      const rawSqlScope = starts(fileRel, 'src/umem/') && !starts(fileRel, 'src/umem/storage/') && !isTest(file) && !CORE_LEGACY.has(fileRel);
      if (rawSqlScope && /\b(?:db|this\.db)\.(?:prepare|exec)\s*\(|\b(?:INSERT|UPDATE|DELETE|CREATE)\s+(?:OR\s+\w+\s+)?(?:TABLE|INDEX|INTO)\b/i.test(line)) {
        hit('no-raw-sql', file, lineNo, line);
      }
      if (starts(fileRel, 'src/umem/') && !starts(fileRel, 'src/umem/storage/') && !isTest(file) && !CORE_LEGACY.has(fileRel) && /['"](?:BEGIN|COMMIT|ROLLBACK)(?:\s+\w+)?['"]/.test(line)) {
        hit('no-tx-literal', file, lineNo, line);
      }
      const configLayer = starts(fileRel, 'src/shared/config/');
      if (!configLayer && (starts(fileRel, 'src/umem/domain/') || starts(fileRel, 'src/shared/') || starts(fileRel, 'src/umem/http/') || starts(fileRel, 'src/umem/entry/')) && /\bprocess\.env\b/.test(line)) {
        hit('no-direct-env', file, lineNo, line);
      }
      if (starts(fileRel, 'src/umem/') && !starts(fileRel, 'src/umem/storage/') && !isTest(file) && !CORE_LEGACY.has(fileRel) && /\bnew\s+DatabaseSync\s*\(/.test(line)) {
        hit('only-storage-db', file, lineNo, line);
      }
    }
  }

  const coreSql = allFiles(path.join(src, 'umem')).filter((file) => file.toLowerCase().endsWith('.sql'));
  const canonical = path.join(src, 'umem', 'schema.sql');
  if (!fs.existsSync(canonical)) errors.push('single-schema missing src/umem/schema.sql');
  for (const file of coreSql) if (path.resolve(file) !== path.resolve(canonical)) errors.push(`single-schema ${rel(file)}: only src/umem/schema.sql is allowed in umem core`);

  // P1/P2 分层骨架：这些文件是规则落地的最低证据，缺失即视为分层未完成。
  const REQUIRED_LAYERS = [
    'src/shared/config/index.js',
    'src/shared/errors/index.js',
    'src/shared/egress/index.js',
    'src/umem/domain/worldbookCapability.js',
    'src/umem/storage/db.js',
    'src/umem/storage/tx.js',
    'src/umem/services/worldbookService.js',
    'src/umem/http/authz.js',
  ];
  for (const file of REQUIRED_LAYERS) {
    if (!fs.existsSync(path.join(root, file))) errors.push(`layering missing ${file}`);
  }
  return { files, errors, waivers };
}

function isDirectRun() {
  return process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}
if (isDirectRun()) {
  const result = runArchitectureGuard();
  if (result.waivers.length) {
    for (const waiver of result.waivers) console.log(`WAIVER ${waiver}`);
  }
  if (result.errors.length) {
    for (const error of result.errors) console.error(`FAIL ${error}`);
    process.exitCode = 1;
  } else {
    console.log(`PASS architecture guard (${result.files.length} source files, ${result.waivers.length} waivers)`);
  }
}
