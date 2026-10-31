#!/usr/bin/env node
// 受控、离线的测试运行器。
// 只发现白名单测试：src/**/*.test.js + tests/meta/**/*.test.js。
// 每个测试进程都以 `--import tests/setup.mjs` 预加载 no-egress 拦截；
// 真实 LLM 探针使用 .mjs，不会被默认入口带出网。
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SETUP = pathToFileURL(join(ROOT, 'tests', 'setup.mjs')).href;

function discoverFiles(base, suffix = '.test.js') {
  const found = [];
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        walk(full);
      } else if (entry.name.endsWith(suffix)) found.push(full);
    }
  };
  walk(base);
  return found.sort();
}

export function discoverTestFiles(root = ROOT) { return discoverFiles(join(root, 'src')); }
export function discoverMetaTestFiles(root = ROOT) { return discoverFiles(join(root, 'tests', 'meta')); }
export const TEST_FILES = discoverTestFiles();
export const META_TEST_FILES = discoverMetaTestFiles();

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try { return resolve(entry) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isDirectRun()) {
  const noMeta = process.argv.includes('--no-meta');
  const metaOnly = process.argv.includes('--meta-only');
  const files = metaOnly
    ? META_TEST_FILES
    : (noMeta ? TEST_FILES : [...TEST_FILES, ...META_TEST_FILES]);
  let failed = 0;
  let passed = 0;
  for (const file of files) {
    console.log(`\n=== ${file.slice(ROOT.length + 1)} ===`);
    const result = spawnSync(
      process.execPath,
      ['--import', SETUP, file],
      { stdio: 'inherit' }
    );
    if (result.status === 0) passed += 1;
    else failed += 1;
  }
  console.log(
    `\n${passed}/${files.length} 个测试文件通过（业务 ${metaOnly ? 0 : TEST_FILES.length}，meta ${META_TEST_FILES.length}）`
  );
  process.exit(failed === 0 ? 0 : 1);
}
