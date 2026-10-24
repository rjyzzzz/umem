// server.test.js
// HTTP 边界专项回归：健康检查信息暴露、鉴权、非法审计来源、token 不外泄。
// 直接 `node src/umem/server.test.js` 运行。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './server.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

async function setup({ preToken, adminToken } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-srv-'));
  const dbPath = path.join(dir, 'umem.db');
  const tokenPath = path.join(dir, 'umem-token');
  if (preToken !== undefined) fs.writeFileSync(tokenPath, preToken);
  const srv = startServer({ port: 0, dbPath, tokenPath, now: () => Date.now(), adminToken });
  await srv.ready;
  const token = fs.readFileSync(tokenPath, 'utf8').trim();
  return { dir, srv, token, base: `http://127.0.0.1:${srv.port}` };
}

async function call(base, pathname, { token, method = 'GET', body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON 也照原样返回 */ }
  return { status: res.status, json, text };
}

async function teardown(ctx) {
  await ctx.srv.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
}

test('/health 免鉴权，但只返回 ok/version（不泄露业务统计）', async () => {
  const ctx = await setup();
  try {
    const r = await call(ctx.base, '/health');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(typeof r.json.version, 'string');
    assert.deepEqual(Object.keys(r.json).sort(), ['ok', 'version'], '不得再带 stats / affinity');
    assert.equal(r.text.includes('stats'), false);
    assert.equal(r.text.includes(ctx.token), false, '响应里绝不能出现 token');
  } finally {
    await teardown(ctx);
  }
});

test('业务接口无 token / 错 token 一律 403，且不回显 token', async () => {
  const ctx = await setup();
  try {
    const none = await call(ctx.base, '/api/stats');
    assert.equal(none.status, 403);
    const wrong = await call(ctx.base, '/api/stats', { token: ctx.token + 'x' });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.text.includes(ctx.token), false);
  } finally {
    await teardown(ctx);
  }
});

test('正确 token 可以访问 /api/stats', async () => {
  const ctx = await setup();
  try {
    const r = await call(ctx.base, '/api/stats', { token: ctx.token });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.ok(r.json.stats);
  } finally {
    await teardown(ctx);
  }
});

test('非法的 source 返回 400，不再静默降级成 ai', async () => {
  const ctx = await setup();
  try {
    const r = await call(ctx.base, '/api/affinity/adjust', {
      token: ctx.token,
      method: 'POST',
      body: { originKey: 'group:1', personId: 'qq:2', delta: 5, source: 'hacker' },
    });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /source/);
  } finally {
    await teardown(ctx);
  }
});

test('空 token 文件会被重新生成（绝不出现空串 token）', async () => {
  const ctx = await setup({ preToken: '   \n' });
  try {
    assert.ok(ctx.token.length >= 32, '空白 token 文件必须被重新生成');
    const ok = await call(ctx.base, '/api/stats', { token: ctx.token });
    assert.equal(ok.status, 200);
    const empty = await call(ctx.base, '/api/stats', { token: '' });
    assert.equal(empty.status, 403, '空 token 不得通过');
  } finally {
    await teardown(ctx);
  }
});

test('配置管理令牌后：管理接口只认管理令牌，主令牌 403', async () => {
  const admin = 'admin-token-for-test';
  const ctx = await setup({ adminToken: admin });
  try {
    const denied = await call(ctx.base, '/api/person/grant', {
      token: ctx.token,
      method: 'POST',
      body: { personId: 'qq:5', accessLevel: 2 },
    });
    assert.equal(denied.status, 403);
    assert.match(denied.json.error, /管理令牌/);

    const ok = await call(ctx.base, '/api/person/grant', {
      token: admin,
      method: 'POST',
      body: { personId: 'qq:5', accessLevel: 2 },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.person.access_level, 2);
  } finally {
    await teardown(ctx);
  }
});

test('管理令牌同时也能访问普通接口', async () => {
  const admin = 'admin-token-for-test';
  const ctx = await setup({ adminToken: admin });
  try {
    const r = await call(ctx.base, '/api/stats', { token: admin });
    assert.equal(r.status, 200);
  } finally {
    await teardown(ctx);
  }
});

test('未配置管理令牌时保持单信任域（主令牌可授权，向后兼容）', async () => {
  const ctx = await setup();
  try {
    const r = await call(ctx.base, '/api/person/grant', {
      token: ctx.token,
      method: 'POST',
      body: { personId: 'qq:6', accessLevel: 1 },
    });
    assert.equal(r.status, 200);
  } finally {
    await teardown(ctx);
  }
});

// ── runner ──────────────────────────────────────────────────────
let passed = 0;
const failures = [];
for (const t of tests) {
  try {
    await t.fn();
    passed++;
  } catch (err) {
    failures.push({ name: t.name, err });
    console.error(`FAIL: ${t.name}\n${err.stack}`);
  }
}

if (failures.length > 0) {
  console.error(`\n${failures.length} test(s) failed`);
  process.exit(1);
}
console.log(`OK ${passed} tests`);
