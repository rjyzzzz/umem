// memory-edit.test.js
// P3 记忆 metadata patch / 正文 replace：唯一写路径、事务回滚、权限与 HTTP 合同。
// 直接 `node src/umem/memory-edit.test.js` 运行（不联网）。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UnifiedMemory } from './service.js';
import { startServer } from './server.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function fresh() {
  const u = new UnifiedMemory({ dbPath: ':memory:' });
  u.init();
  return u;
}

async function setupServer({ adminToken, clientToken, clientAs } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-edit-'));
  const srv = startServer({
    port: 0,
    dbPath: path.join(dir, 'umem.db'),
    tokenPath: path.join(dir, 'token'),
    now: () => 1_700_000_000_000,
    adminToken,
    clientToken,
    clientAs,
  });
  await srv.ready;
  const token = fs.readFileSync(path.join(dir, 'token'), 'utf8').trim();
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
  try { json = JSON.parse(text); } catch { /* 非 JSON 原样返回 */ }
  return { status: res.status, json, text };
}

async function teardown(ctx) {
  await ctx.srv.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
}

test('patch：只改 metadata，正文不变，并写 memory.patch 审计', () => {
  const u = fresh();
  try {
    const mem = u.remember({
      kind: 'fact',
      subject: 'self',
      author: 'qq:1',
      text: '正文不可变',
      sensitivity: 1,
      extra: { old: true },
      expiresAt: null,
    });

    const patched = u.patchMemory(mem.id, {
      sensitivity: 2,
      extra: { next: true },
      status: 'archived',
      expiresAt: 1_800_000_000_000,
    }, { actor: 'qq:1' });

    assert.equal(patched.id, mem.id);
    assert.equal(patched.text, '正文不可变', 'patch 不允许改正文');
    assert.equal(patched.sensitivity, 2);
    assert.equal(patched.status, 'archived');
    assert.equal(patched.expires_at, 1_800_000_000_000);
    assert.deepEqual(JSON.parse(patched.extra), { next: true });

    const audit = u.audit(50).find((row) => row.action === 'memory.patch');
    assert.ok(audit, '必须写 memory.patch 审计');
    assert.equal(audit.target, String(mem.id));
    assert.match(audit.detail, /sensitivity/);
    assert.equal(audit.detail.includes('正文不可变'), false, '审计不得含正文');
  } finally {
    u.close();
  }
});

test('patch：kind/subject/text 一律 MEMORY_IMMUTABLE_FIELD，且不产生写入', () => {
  const u = fresh();
  try {
    const mem = u.remember({ kind: 'fact', subject: 'self', author: 'qq:1', text: '旧正文' });
    for (const patch of [{ text: '新正文' }, { kind: 'note' }, { subject: 'name:x' }]) {
      assert.throws(
        () => u.patchMemory(mem.id, patch),
        (err) => {
          assert.equal(err.code, 'MEMORY_IMMUTABLE_FIELD');
          return true;
        }
      );
    }
    const after = u.store.getMemory(mem.id);
    assert.equal(after.text, '旧正文');
    assert.equal(after.kind, 'fact');
    assert.equal(after.subject, 'self');
  } finally {
    u.close();
  }
});

test('patch：空 patch 400、不存在 404、非作者 403（可读不等于可改）', () => {
  const u = fresh();
  try {
    const mem = u.remember({ kind: 'fact', subject: 'self', author: 'qq:1', text: '公开记忆', sensitivity: 0 });
    u.upsertPerson({ personId: 'qq:2', role: 'member', accessLevel: 1 });
    u.upsertPerson({ personId: 'qq:9', role: 'owner', accessLevel: 3 });

    assert.throws(() => u.patchMemory(mem.id, {}), /没有可更新的字段/);
    assert.throws(
      () => u.patchMemory(999999, { sensitivity: 1 }),
      (err) => err.code === 'MEMORY_NOT_FOUND'
    );
    assert.throws(
      () => u.patchMemory(mem.id, { sensitivity: 2 }, { as: 'qq:2' }),
      (err) => err.status === 403
    );
    const byOwner = u.patchMemory(mem.id, { sensitivity: 2 }, { as: 'qq:9' });
    assert.equal(byOwner.sensitivity, 2);
  } finally {
    u.close();
  }
});

test('replace：同事务新建 + 归档旧行，双向 extra 链接，FTS 指向新行', () => {
  const u = fresh();
  try {
    const old = u.remember({
      kind: 'fact',
      subject: 'self',
      author: 'qq:1',
      text: '旧正文',
      sensitivity: 1,
      extra: { keep: 'yes' },
      expiresAt: null,
    });

    const result = u.replaceMemory(old.id, { text: '新正文' }, { actor: 'qq:1' });
    assert.notEqual(result.memory.id, old.id);
    assert.equal(result.replaced, old.id);
    assert.equal(result.memory.text, '新正文');
    assert.equal(result.memory.kind, 'fact', '未提供的字段沿用旧行');
    assert.equal(result.memory.author, 'qq:1');
    assert.equal(result.memory.sensitivity, 1);
    assert.deepEqual(JSON.parse(result.memory.extra), { keep: 'yes', replaces: old.id });

    const archived = u.store.getMemory(old.id);
    assert.equal(archived.status, 'archived');
    assert.equal(JSON.parse(archived.extra).replacedBy, result.memory.id);

    const active = u.store.listMemories({ status: 'active' });
    assert.equal(active.some((row) => row.id === old.id), false, '旧行不得再被召回');
    assert.equal(u.store.searchMemories({ query: '旧正文' }).length, 0);
    assert.equal(u.store.searchMemories({ query: '新正文' }).length, 1);

    const audit = u.audit(100).find((row) => row.action === 'memory.replace');
    assert.ok(audit);
    assert.match(audit.detail, /replacedBy/);
    assert.equal(audit.detail.includes('新正文'), false, '审计不得含正文');
  } finally {
    u.close();
  }
});

test('replace：归档旧行失败时整笔回滚（新行 / FTS / 审计都不留）', () => {
  const u = fresh();
  try {
    const old = u.remember({ kind: 'fact', subject: 'self', author: 'qq:1', text: '旧正文' });
    const original = u.store.updateMemory.bind(u.store);
    u.store.updateMemory = (id, patch) => {
      if (Number(id) === Number(old.id) && patch.status === 'archived') {
        throw new Error('inject-archive-failure');
      }
      return original(id, patch);
    };

    assert.throws(
      () => u.replaceMemory(old.id, { text: '新正文' }),
      /inject-archive-failure/
    );
    u.store.updateMemory = original;

    assert.equal(u.store.getMemory(old.id).status, 'active');
    assert.equal(u.store.listMemories({ status: 'active' }).length, 1);
    assert.equal(u.store.searchMemories({ query: '新正文' }).length, 0);
    assert.equal(u.audit(100).some((row) => row.action === 'memory.replace'), false);
    assert.equal(u.store.getMemory(old.id).text, '旧正文');
  } finally {
    u.close();
  }
});

test('replace：正文相同 / 新正文已属于另一条记忆都拒绝', () => {
  const u = fresh();
  try {
    const old = u.remember({ kind: 'fact', subject: 'self', author: 'qq:1', text: '旧正文' });
    const other = u.remember({ kind: 'fact', subject: 'self', author: 'qq:1', text: '另一条' });

    assert.throws(
      () => u.replaceMemory(old.id, { text: '旧正文' }),
      (err) => err.code === 'MEMORY_REPLACE_UNCHANGED'
    );
    assert.throws(
      () => u.replaceMemory(old.id, { text: '另一条' }),
      (err) => err.code === 'MEMORY_KEY_CONFLICT'
    );
    assert.equal(u.store.getMemory(other.id).status, 'active');
    assert.equal(u.store.getMemory(old.id).status, 'active');
  } finally {
    u.close();
  }
});

test('HTTP：PATCH /api/memory/:id 与 POST /api/memory/replace 走 service，普通令牌 403', async () => {
  const clientAs = 'qq:200';
  const clientToken = 'client-token-for-edit';
  const admin = 'admin-token-for-edit';
  const ctx = await setupServer({ adminToken: admin, clientToken, clientAs });
  try {
    const createdByClient = await call(ctx.base, '/api/memory', {
      token: clientToken,
      method: 'POST',
      body: { text: '客户端记忆', kind: 'note' },
    });
    assert.equal(createdByClient.status, 200);
    assert.equal(createdByClient.json.memory.author, clientAs);
    const id = createdByClient.json.memory.id;

    // 普通令牌不能 patch / replace（资源白名单）
    const clientPatch = await call(ctx.base, `/api/memory/${id}`, {
      token: clientToken,
      method: 'PATCH',
      body: { sensitivity: 1 },
    });
    assert.equal(clientPatch.status, 403);
    assert.equal(clientPatch.json.code, 'CLIENT_PATH_DENIED');

    const clientReplace = await call(ctx.base, '/api/memory/replace', {
      token: clientToken,
      method: 'POST',
      body: { id, text: '客户端替换' },
    });
    assert.equal(clientReplace.status, 403);
    assert.equal(clientReplace.json.code, 'CLIENT_PATH_DENIED');

    // 主令牌（service）：metadata patch 成功，正文不变
    const patched = await call(ctx.base, `/api/memory/${id}`, {
      token: ctx.token,
      method: 'PATCH',
      body: { sensitivity: 2, expiresAt: null },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.memory.text, '客户端记忆');
    assert.equal(patched.json.memory.sensitivity, 2);

    // 正文是不可变字段：400 MEMORY_IMMUTABLE_FIELD
    const immutable = await call(ctx.base, `/api/memory/${id}`, {
      token: ctx.token,
      method: 'PATCH',
      body: { text: '想原地改正文' },
    });
    assert.equal(immutable.status, 400);
    assert.equal(immutable.json.code, 'MEMORY_IMMUTABLE_FIELD');

    // replace：新行 + 旧行归档
    const replaced = await call(ctx.base, '/api/memory/replace', {
      token: ctx.token,
      method: 'POST',
      body: { id, text: '替换后的正文' },
    });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.json.replaced, id);
    assert.equal(replaced.json.memory.text, '替换后的正文');
    assert.equal(replaced.json.outcome, 'created');
    assert.notEqual(replaced.json.memory.id, id);
  } finally {
    await teardown(ctx);
  }
});

test('HTTP：patch 带 as 时按写权限拒绝冒充者', async () => {
  const admin = 'admin-token-for-edit-as';
  const ctx = await setupServer({ adminToken: admin });
  try {
    const created = await call(ctx.base, '/api/memory', {
      token: ctx.token,
      method: 'POST',
      body: { text: '作者是 qq:1', author: 'qq:1', kind: 'note' },
    });
    assert.equal(created.status, 200);
    const id = created.json.memory.id;

    const denied = await call(ctx.base, `/api/memory/${id}`, {
      token: ctx.token,
      method: 'PATCH',
      body: { sensitivity: 1, as: 'qq:2' },
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.code, 'AUTH_FAILED');

    const allowed = await call(ctx.base, `/api/memory/${id}`, {
      token: ctx.token,
      method: 'PATCH',
      body: { sensitivity: 1, as: 'qq:1' },
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.json.memory.sensitivity, 1);
  } finally {
    await teardown(ctx);
  }
});

test('HTTP replace：未提供的 kind/subject/author/sensitivity/evidence/extra 必须沿用旧行', async () => {
  const admin = 'admin-token-for-replace-inherit';
  const ctx = await setupServer({ adminToken: admin });
  try {
    const created = await call(ctx.base, '/api/memory', {
      token: ctx.token,
      method: 'POST',
      body: {
        kind: 'fact',
        subject: 'self',
        author: 'qq:1',
        text: '旧正文',
        sensitivity: 2,
        originKey: 'group:1',
        originKind: 'group',
        evidence: '旧正文',
        extra: { keep: 'yes' },
      },
    });
    assert.equal(created.status, 200);
    const id = created.json.memory.id;

    // 只给 id + 新正文：其余字段必须从旧行继承，不能被校验器的默认值覆盖。
    const replaced = await call(ctx.base, '/api/memory/replace', {
      token: ctx.token,
      method: 'POST',
      body: { id, text: '新正文' },
    });
    assert.equal(replaced.status, 200);
    const memory = replaced.json.memory;
    assert.equal(memory.kind, 'fact', 'kind 必须沿用旧行，不能被默认 note 覆盖');
    assert.equal(memory.subject, 'self');
    assert.equal(memory.author, 'qq:1', 'author 必须沿用旧行，不能被默认 system 覆盖');
    assert.equal(memory.sensitivity, 2, 'sensitivity 必须沿用旧行，不能被默认值覆盖');
    assert.equal(memory.origin_key, 'group:1');
    assert.equal(memory.evidence, '旧正文');
    assert.deepEqual(JSON.parse(memory.extra), { keep: 'yes', replaces: id });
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
    passed += 1;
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
