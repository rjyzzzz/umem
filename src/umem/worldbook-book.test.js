// worldbook-book.test.js
// P7 世界书 book CRUD + 书级预算 + v2 能力表回归。
// 直接 `node src/umem/worldbook-book.test.js` 运行。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './server.js';
import { UnifiedMemory } from './service.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

async function setup({ adminToken } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-wb-book-'));
  const srv = startServer({
    port: 0,
    dbPath: path.join(dir, 'umem.db'),
    tokenPath: path.join(dir, 'token'),
    now: () => 1_700_000_000_000,
    adminToken,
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

test('book CRUD 默认 admin-only：主令牌 403，admin 可增删改查', async () => {
  const admin = 'admin-token-for-book-test';
  const ctx = await setup({ adminToken: admin });
  try {
    const createByMain = await call(ctx.base, '/api/worldbook/book', {
      token: ctx.token,
      method: 'POST',
      body: { id: 'book-1', title: '世界观', maxEntries: 2, charBudget: 1000 },
    });
    assert.equal(createByMain.status, 403);
    assert.equal(createByMain.json.code, 'ADMIN_TOKEN_REQUIRED');

    const created = await call(ctx.base, '/api/worldbook/book', {
      token: admin,
      method: 'POST',
      body: { id: 'book-1', title: '世界观', description: '基础设定', priority: 5, maxEntries: 2, charBudget: 1000 },
    });
    assert.equal(created.status, 200);
    assert.equal(created.json.book.id, 'book-1');
    assert.equal(created.json.book.maxEntries, 2);
    assert.equal(created.json.book.enabled, true);

    const list = await call(ctx.base, '/api/worldbook/books', { token: admin });
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.items.map((book) => book.id), ['book-1']);

    const one = await call(ctx.base, '/api/worldbook/book?id=book-1', { token: admin });
    assert.equal(one.status, 200);
    assert.equal(one.json.book.title, '世界观');

    const updated = await call(ctx.base, '/api/worldbook/book', {
      token: admin,
      method: 'POST',
      body: { id: 'book-1', title: '世界观 v2', priority: 9 },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.book.title, '世界观 v2');
    assert.equal(updated.json.book.priority, 9);
    assert.equal(updated.json.book.maxEntries, 2, '未提供的字段保持不变');

    const deleted = await call(ctx.base, '/api/worldbook/book/delete', {
      token: admin,
      method: 'POST',
      body: { id: 'book-1' },
    });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.json.ok, true);
    const gone = await call(ctx.base, '/api/worldbook/book?id=book-1', { token: admin });
    assert.equal(gone.status, 404);
    assert.equal(gone.json.code, 'WORLDBOOK_BOOK_NOT_FOUND');
  } finally {
    await teardown(ctx);
  }
});

test('未配置 admin token：book 接口 403 ADMIN_TOKEN_NOT_CONFIGURED', async () => {
  const ctx = await setup();
  try {
    const r = await call(ctx.base, '/api/worldbook/books', { token: ctx.token });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'ADMIN_TOKEN_NOT_CONFIGURED');
  } finally {
    await teardown(ctx);
  }
});

test('书级预算生效：maxEntries 限制每本书激活条数', () => {
  const u = new UnifiedMemory({ dbPath: ':memory:' });
  u.init();
  try {
    u.worldBookBookUpsert({ id: 'book-a', title: 'A', maxEntries: 1 });
    u.worldBookUpsert({ id: 'e1', bookId: 'book-a', title: '猫', content: '阿露是猫', primaryKeywords: ['猫'] });
    u.worldBookUpsert({ id: 'e2', bookId: 'book-a', title: '狗', content: '阿露是狗', primaryKeywords: ['狗'] });

    const r = u.worldBookResolve({ scanText: '猫 狗', originKey: 'group:1', record: false });
    assert.equal(r.activated.length, 1, '书级 maxEntries=1 只允许一条');
    assert.ok(r.dropped.some((item) => item.reason === 'book_max_entries'));

    // 不在书里的条目不受书级预算影响
    u.worldBookUpsert({ id: 'e3', title: '鸟', content: '阿露是鸟', primaryKeywords: ['鸟'] });
    const r2 = u.worldBookResolve({ scanText: '猫 狗 鸟', originKey: 'group:1', record: false });
    assert.ok(r2.activated.some((item) => item.id === 'e3'));
  } finally {
    u.close();
  }
});

test('书删除后条目保留但 bookId 清空，旧书不再影响预算', () => {
  const u = new UnifiedMemory({ dbPath: ':memory:' });
  u.init();
  try {
    u.worldBookBookUpsert({ id: 'book-x', title: 'X', maxEntries: 1 });
    u.worldBookUpsert({ id: 'e1', bookId: 'book-x', title: '猫', content: '猫', primaryKeywords: ['猫'] });
    const deleted = u.worldBookBookDelete('book-x');
    assert.equal(deleted.ok, true);
    assert.equal(u.worldBookList({ bookId: 'book-x' }).length, 0);
    assert.equal(u.worldBookList().length, 1, '条目本身必须保留');
    assert.equal(u.worldBookList()[0].bookId, null, 'book_id 必须清空');
    assert.throws(() => u.worldBookBookGet('book-x'), /书不存在/);
  } finally {
    u.close();
  }
});

test('v2 能力表：scope 键顺序不同仍视为同值（历史条目可编辑）', () => {
  const u = new UnifiedMemory({ dbPath: ':memory:' });
  u.init();
  try {
    // 绕过 service 模拟历史 v2 数据
    u.store.upsertWorldBookEntry({
      id: 'legacy-scope',
      title: '旧',
      content: '内容',
      scope: { groups: ['1', '2'], sessions: ['group:1'] },
    });
    const updated = u.worldBookUpsert({
      id: 'legacy-scope',
      title: '新',
      content: '内容',
      scope: { sessions: ['group:1'], groups: ['2', '1'] },
    });
    assert.equal(updated.title, '新');
  } finally {
    u.close();
  }
});

test('v2 拒绝返回 WORLDBOOK_V2_UNSUPPORTED 机器码', async () => {
  const admin = 'admin-token-for-v2-code';
  const ctx = await setup({ adminToken: admin });
  try {
    const r = await call(ctx.base, '/api/worldbook/entry', {
      token: admin,
      method: 'POST',
      body: { id: 'e-v2', title: 't', content: 'c', cooldownTurns: 3 },
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'WORLDBOOK_V2_UNSUPPORTED');
  } finally {
    await teardown(ctx);
  }
});

test('v2 字段合同：能力表所有非默认值都 400，默认值可保存', async () => {
  const admin = 'admin-token-for-v2-contract';
  const ctx = await setup({ adminToken: admin });
  try {
    const nonDefaults = [
      { recursive: true },
      { maxRecursiveDepth: 1 },
      { exclusiveGroup: 'g1' },
      { allowMultipleInGroup: true },
      { cooldownTurns: 1 },
      { scope: { groups: ['1'] } },
      { scope: { speakerIds: ['qq:1'] } },
      { scope: { blockGroups: ['1'] } },
    ];
    for (const [index, extra] of nonDefaults.entries()) {
      const r = await call(ctx.base, '/api/worldbook/entry', {
        token: admin,
        method: 'POST',
        body: { id: `e-v2-${index}`, title: 't', content: 'c', ...extra },
      });
      assert.equal(r.status, 400, `${JSON.stringify(extra)} 必须被拒绝`);
      assert.equal(r.json.code, 'WORLDBOOK_V2_UNSUPPORTED', `${JSON.stringify(extra)} code`);
    }

    const defaults = await call(ctx.base, '/api/worldbook/entry', {
      token: admin,
      method: 'POST',
      body: {
        id: 'e-v2-defaults',
        title: 't',
        content: 'c',
        recursive: false,
        maxRecursiveDepth: 0,
        allowMultipleInGroup: false,
        cooldownTurns: 0,
        scope: { groups: [], speakerIds: [], blockGroups: [] },
      },
    });
    assert.equal(defaults.status, 200);
    assert.equal(defaults.json.entry.recursive, false);
    assert.equal(defaults.json.entry.maxRecursiveDepth, 0);
    assert.equal(defaults.json.entry.cooldownTurns, 0);
    assert.deepEqual(defaults.json.entry.scope, { groups: [], speakerIds: [], blockGroups: [] });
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
