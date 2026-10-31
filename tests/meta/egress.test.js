#!/usr/bin/env node
// tests/meta/egress.test.js —— no-egress 运行时 + 静态两层检查。
import assert from 'node:assert/strict';
import '../setup.mjs';
import { ALLOWED_HOSTS, EgressBlockedError, isHostAllowed } from '../setup.mjs';
import { runEgressGuard, NETWORK_ALLOWLIST } from '../../scripts/egress-guard.mjs';

// 1) 静态扫描：src/tests 中没有白名单外的 fetch/http.request；tests 中没有远程 URL。
const guard = runEgressGuard();
assert.deepEqual(guard.errors, [], guard.errors.join('\n'));
assert.ok(guard.files.length > 0);
assert.ok(NETWORK_ALLOWLIST.includes('src/extract/llm.js'));

// 2) 运行时拦截：loopback 放行，公网 host 直接抛 EgressBlockedError（不会真的联网）。
assert.equal(isHostAllowed('127.0.0.1'), true);
assert.equal(isHostAllowed('localhost'), true);
assert.equal(isHostAllowed('example.com'), false);
assert.equal(ALLOWED_HOSTS.includes('127.0.0.1'), true);

await assert.rejects(
  () => fetch('https://example.com/umem-no-egress-probe'), // egress-allow: example.com — intentional negative test
  (err) => {
    assert.ok(err instanceof EgressBlockedError);
    assert.equal(err.code, 'EGRESS_BLOCKED');
    return true;
  }
);

console.log(`PASS egress meta (allowlist: ${ALLOWED_HOSTS.join(', ')})`);
