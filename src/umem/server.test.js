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

async function setup({ preToken, adminToken, clientToken, clientAs } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-srv-'));
  const dbPath = path.join(dir, 'umem.db');
  const tokenPath = path.join(dir, 'umem-token');
  if (preToken !== undefined) fs.writeFileSync(tokenPath, preToken);
  const srv = startServer({
    port: 0,
    dbPath,
    tokenPath,
    now: () => Date.now(),
    adminToken,
    clientToken,
    clientAs,
  });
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

// ── 身份边界：普通令牌不得冒充他人 ──────────────────────────────

test('普通令牌：不能通过 as 冒充 owner，身份由服务端绑定', async () => {
  const clientAs = 'qq:200';
  const clientToken = 'client-token-for-test';
  const ctx = await setup({ clientToken, clientAs });
  try {
    // owner 建档
    await call(ctx.base, '/api/person', {
      token: ctx.token,
      method: 'POST',
      body: { personId: 'qq:1', role: 'owner', accessLevel: 3 },
    });

    // 不指定 as：服务端钉成绑定身份
    const own = await call(ctx.base, '/api/recall', { token: clientToken });
    assert.equal(own.status, 200);
    assert.equal(own.json.as, clientAs);

    // 指定成绑定身份：允许
    const pinned = await call(ctx.base, `/api/recall?as=${encodeURIComponent(clientAs)}`, {
      token: clientToken,
    });
    assert.equal(pinned.status, 200);

    // 冒充 owner：403
    const spoof = await call(ctx.base, '/api/recall?as=qq:1', { token: clientToken });
    assert.equal(spoof.status, 403);
    assert.match(spoof.json.error, /as/);

    // 主令牌（服务身份）仍可注入任意 as —— 桥接兼容
    const bridge = await call(ctx.base, '/api/recall?as=qq:1', { token: ctx.token });
    assert.equal(bridge.status, 200);
    assert.equal(bridge.json.as, 'qq:1');
  } finally {
    await teardown(ctx);
  }
});

test('普通令牌：好感度写入一律拒绝（不能改任何人，包括自己）', async () => {
  const clientAs = 'qq:200';
  const clientToken = 'client-token-for-test';
  const ctx = await setup({ clientToken, clientAs });
  try {
    const baseBody = { originKey: 'group:1', personId: 'qq:2', delta: 5 };

    // 伪造身份字段 → 403（路径策略先拦一层）
    for (const extra of [{ as: 'qq:1' }, { actor: 'qq:1' }, { source: 'owner' }]) {
      const r = await call(ctx.base, '/api/affinity/adjust', {
        token: clientToken,
        method: 'POST',
        body: { ...baseBody, ...extra },
      });
      assert.equal(r.status, 403, `${JSON.stringify(extra)} 应被拒绝`);
    }

    // 连「正常」好感度写入也不允许（普通令牌不是服务身份）
    const plain = await call(ctx.base, '/api/affinity/adjust', {
      token: clientToken,
      method: 'POST',
      body: baseBody,
    });
    assert.equal(plain.status, 403);
    assert.match(plain.json.error, /无权访问/);
  } finally {
    await teardown(ctx);
  }
});

test('普通令牌：不能改好感度开关、世界书、人员与统计', async () => {
  const clientToken = 'client-token-for-test';
  const ctx = await setup({ clientToken, clientAs: 'qq:200' });
  try {
    const denied = [
      ['POST', '/api/affinity/switch', { scope: 'global', enabled: false }],
      ['POST', '/api/worldbook/entry', { id: 'e1', title: 't', content: 'c' }],
      ['POST', '/api/worldbook/entry/delete', { id: 'e1' }],
      ['POST', '/api/worldbook/inject', { originKey: 'group:1', entryIds: [] }],
      ['GET', '/api/persons', undefined],
      ['GET', '/api/stats', undefined],
      ['GET', '/api/affinity/list', undefined],
      ['GET', '/api/worldbook/list', undefined],
    ];
    for (const [method, path, body] of denied) {
      const r = await call(ctx.base, path, { token: clientToken, method, body });
      assert.equal(r.status, 403, `${method} ${path} 应被拒绝，实际 ${r.status}`);
    }
  } finally {
    await teardown(ctx);
  }
});

test('普通令牌：只能读自己的 person 记录', async () => {
  const clientAs = 'qq:200';
  const clientToken = 'client-token-for-test';
  const ctx = await setup({ clientToken, clientAs });
  try {
    // recall 会按绑定身份建档
    await call(ctx.base, '/api/recall', { token: clientToken });

    const self = await call(ctx.base, `/api/person/${encodeURIComponent(clientAs)}`, {
      token: clientToken,
    });
    assert.equal(self.status, 200);

    const other = await call(ctx.base, '/api/person/qq:1', { token: clientToken });
    assert.equal(other.status, 403);
    assert.match(other.json.error, /无权访问/);
  } finally {
    await teardown(ctx);
  }
});

test('普通令牌：伪造 memory author 被拒绝，正常写入 author 被强制为绑定身份', async () => {
  const clientAs = 'qq:200';
  const clientToken = 'client-token-for-test';
  const ctx = await setup({ clientToken, clientAs });
  try {
    const forged = await call(ctx.base, '/api/memory', {
      token: clientToken,
      method: 'POST',
      body: { text: '伪造作者', author: 'qq:1' },
    });
    assert.equal(forged.status, 403);
    assert.match(forged.json.error, /author/);

    const ok = await call(ctx.base, '/api/memory', {
      token: clientToken,
      method: 'POST',
      body: { text: '自己的记忆' },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.memory.author, clientAs, 'author 必须被钉成绑定身份');
  } finally {
    await teardown(ctx);
  }
});

test('主令牌（服务身份）：桥接调用仍然正常（好感度 / 世界书）', async () => {
  const ctx = await setup();
  try {
    const adjust = await call(ctx.base, '/api/affinity/adjust', {
      token: ctx.token,
      method: 'POST',
      body: { originKey: 'group:1', personId: 'qq:2', delta: 5 },
    });
    assert.equal(adjust.status, 200);
    assert.equal(adjust.json.affinity.value, 55);

    const entry = await call(ctx.base, '/api/worldbook/entry', {
      token: ctx.token,
      method: 'POST',
      body: { id: 'e-main', title: '设定', content: '阿露是猫' },
    });
    assert.equal(entry.status, 200);

    const sw = await call(ctx.base, '/api/affinity/switch', {
      token: ctx.token,
      method: 'POST',
      body: { scope: 'global', enabled: true },
    });
    assert.equal(sw.status, 200);
  } finally {
    await teardown(ctx);
  }
});

test('普通令牌不能访问管理接口（即使未配置管理令牌）', async () => {
  const clientToken = 'client-token-for-test';
  const ctx = await setup({ clientToken, clientAs: 'qq:200' });
  try {
    const r = await call(ctx.base, '/api/person/grant', {
      token: clientToken,
      method: 'POST',
      body: { personId: 'qq:9', accessLevel: 3 },
    });
    assert.equal(r.status, 403);
    assert.match(r.json.error, /管理接口/);
  } finally {
    await teardown(ctx);
  }
});

test('配置普通令牌但缺绑定身份时启动即失败', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-srv-bad-'));
  try {
    assert.throws(
      () =>
        startServer({
          port: 0,
          dbPath: path.join(dir, 'db.sqlite'),
          tokenPath: path.join(dir, 'token'),
          clientToken: 'only-token',
        }),
      /UMEM_CLIENT_AS/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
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
