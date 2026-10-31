#!/usr/bin/env node
import assert from 'node:assert/strict';
import { runArchitectureGuard } from '../../scripts/architecture-guard.mjs';

const result = runArchitectureGuard();
assert.deepEqual(result.errors, [], result.errors.join('\n'));
for (const waiver of result.waivers) console.log(`WAIVER ${waiver}`);
console.log(`PASS architecture meta (${result.files.length} source files)`);
