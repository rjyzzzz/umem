#!/usr/bin/env node
// Run each plugin test file in its own process. `node --test` spawns workers
// with piped stdio, which some sandboxes reject with EPERM; stdio: 'inherit'
// keeps the same per-file isolation without that restriction.
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const TEST_DIR = fileURLToPath(new URL('.', import.meta.url));
const files = readdirSync(TEST_DIR)
  .filter((name) => name.endsWith('.test.js'))
  .sort();

let failed = 0;
for (const name of files) {
  console.log(`\n=== test/${name} ===`);
  const result = spawnSync(process.execPath, [join(TEST_DIR, name)], { stdio: 'inherit' });
  if (result.status !== 0) failed += 1;
}
console.log(`\n${files.length - failed}/${files.length} plugin test files passed`);
process.exit(failed === 0 ? 0 : 1);
