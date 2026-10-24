// validation.test.js
// 第三批专项回归：HTTP 集中校验（400 而不是 500）、拒绝时零写入、唯一冲突 409。
// 直接 `node src/umem/validation.test.js` 运行。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, mapError, resolveMigrationPath } from './server.js';
import { UnifiedMemory } from './service.js';
import { LIMITS } from './validate.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-val-'));
  const srv = startServer({
    port: 0,
    dbPath: path.join(dir, 'umem.db'),
    tokenPath: path.join(dir, 'token'),
    now: () => 1_700_000_000_000,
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
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}

async function teardown(ctx) {
  await ctx.srv.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
}

async function memoryCount(ctx) {
  const r = await call(ctx.base, '/api/stats', { token: ctx.token });
  return r.json.stats.memories;
}

test('未知 kind → 400，且不产生写入', async () => {
  const ctx = await setup();
  try {
    const r = await call(ctx.base, '/api/memory', {
      token: ctx.token,
      method: 'POST',
      body: { text: '一条记忆', kind: 'not-a-kind' },
    });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /kind/);
    assert.equal(await memoryCount(ctx), 0, '校验失败不得留下脏行');
  } finally {
    await teardown(ctx);
  }
});

test('sensitivity 越界 → 400', async () => {
  const ctx = await setup();
  try {
    const r = await call(ctx.base, '/api/memory', {
      token: ctx.token,
      method: 'POST',
      body: { text: '越界敏感度', sensitivity: 9 },
    });
    assert.equal(r.status, 400);
    assert.equal(await memoryCount(ctx), 0);
  } finally {
    await teardown(ctx);
  }
});

test('超长正文 → 400（不会落到 SQLite）', async () => {
  const ctx = await setup();
  try {
    const r = await call(ctx.base, '/api/memory', {
      token: ctx.token,
      method: 'POST',
      body: { text: 'x'.repeat(LIMITS.TEXT + 1) },
    });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /text/);
    assert.equal(await memoryCount(ctx), 0);
  } finally {
    await teardown(ctx);
  }
});

test('extra 序列化超限 → 400', async () => {
  const ctx = await setup();
  try {
    const r = await call(ctx.base, '/api/memory', {
      token: ctx.token,
      method: 'POST',
      body: { text: '带大 extra', extra: { blob: 'x'.repeat(LIMITS.EXTRA_BYTES + 100) } },
    });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /extra/);
    assert.equal(await memoryCount(ctx), 0);
  } finally {
    await teardown(ctx);
  }
});

test('originKey 含控制字符 → 400', async () => {
  const ctx = await setup();
  try {
    const r = await call(ctx.base, '/api/memory', {
      token: ctx.token,
      method: 'POST',
      body: { text: '控制字符', originKey: '\u0007group:1' },
    });
    assert.equal(r.status, 400);
    assert.equal(await memoryCount(ctx), 0);
  } finally {
    await teardown(ctx);
  }
});

test('合法写入 → 200，且能被召回', async () => {
  const ctx = await setup();
  try {
    const w = await call(ctx.base, '/api/memory', {
      token: ctx.token,
      method: 'POST',
      body: {
        text: '他特别爱较真',
        kind: 'impression',
        author: 'ai',
        originKey: 'group:1',
        originKind: 'group',
        sensitivity: 0,
      },
    });
    assert.equal(w.status, 200);
    assert.ok(w.json.memory.id > 0);

    const r = await call(ctx.base, '/api/recall?as=qq:1&q=' + encodeURIComponent('较真'), {
      token: ctx.token,
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.items.length, 1);
  } finally {
    await teardown(ctx);
  }
});

test('recall 参数校验：缺 as / limit 越界 → 400', async () => {
  const ctx = await setup();
  try {
    assert.equal((await call(ctx.base, '/api/recall', { token: ctx.token })).status, 400);
    assert.equal(
      (await call(ctx.base, '/api/recall?as=qq:1&limit=0', { token: ctx.token })).status,
      400
    );
    assert.equal(
      (await call(ctx.base, '/api/recall?as=qq:1&limit=99999', { token: ctx.token })).status,
      400
    );
    assert.equal(
      (await call(ctx.base, '/api/recall?as=qq:1&limit=abc', { token: ctx.token })).status,
      400
    );
  } finally {
    await teardown(ctx);
  }
});

test('person role 非法 → 400', async () => {
  const ctx = await setup();
  try {
    const r = await call(ctx.base, '/api/person', {
      token: ctx.token,
      method: 'POST',
      body: { personId: 'qq:9', role: 'god' },
    });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /role/);
  } finally {
    await teardown(ctx);
  }
});

test('世界书条目缺 title → 400', async () => {
  const ctx = await setup();
  try {
    const r = await call(ctx.base, '/api/worldbook/entry', {
      token: ctx.token,
      method: 'POST',
      body: { id: 'e1', content: '内容' },
    });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /title/);
  } finally {
    await teardown(ctx);
  }
});

test('错误映射：唯一约束 409、权限 403、校验 400、内部故障 500', () => {
  const unique = mapError(new Error('UNIQUE constraint failed: memory.kind, memory.subject'));
  assert.equal(unique.status, 409);
  assert.equal(unique.message.includes('constraint failed'), false, '不应回显底层 SQL 细节');

  // ★ 旧实现把 /cannot/ 一律当 403，导致内部故障被伪装成权限问题
  const internal = mapError(new Error('cannot open database'));
  assert.equal(internal.status, 500);
  assert.equal(internal.message, '内部错误', '不向客户端回显底层细节');

  assert.equal(mapError(new Error('cannot start a transaction within a transaction')).status, 500);
  assert.equal(mapError(new Error('fts5: syntax error near "x"')).status, 500);
  assert.equal(mapError(new Error('权限不足')).status, 403);

  const validation = mapError(Object.assign(new Error('text 必填'), { name: 'ValidationError' }));
  assert.equal(validation.status, 400);

  // 显式 status 优先于文本猜测
  assert.equal(mapError(Object.assign(new Error('随便什么文本'), { status: 404 })).status, 404);
  assert.equal(mapError(new Error('database disk image is malformed')).status, 500);
});

test('分页接口统一校验 limit（1~500，拒绝 0/负数/NaN/Infinity/小数）', async () => {
  const ctx = await setup();
  try {
    const badValues = ['0', '-1', 'abc', 'Infinity', 'NaN', '1.5', '501'];
    const paths = [
      '/api/audit?limit=',
      '/api/worldbook/list?limit=',
      '/api/worldbook/injections?limit=',
      '/api/affinity/history?limit=',
    ];
    for (const prefix of paths) {
      for (const value of badValues) {
        const r = await call(ctx.base, prefix + value, { token: ctx.token });
        assert.equal(r.status, 400, `${prefix}${value} 应返回 400，实际 ${r.status}`);
      }
      const ok = await call(ctx.base, prefix + '500', { token: ctx.token });
      assert.equal(ok.status, 200, `${prefix}500 应合法`);
    }
  } finally {
    await teardown(ctx);
  }
});

test('世界书 resolve / inject：类型与大小边界', async () => {
  const ctx = await setup();
  try {
    const resolve = (extra) =>
      call(ctx.base, '/api/worldbook/resolve', {
        token: ctx.token,
        method: 'POST',
        body: { scanText: '测试', originKey: 'group:1', ...extra },
      });

    assert.equal((await resolve({ scanText: 'x'.repeat(LIMITS.SCAN_TEXT + 1) })).status, 400);
    assert.equal((await resolve({ options: [] })).status, 400);
    assert.equal((await resolve({ options: { blob: 'x'.repeat(LIMITS.OPTIONS_BYTES + 100) } })).status, 400);
    assert.equal((await resolve({ turn: 'NaN' })).status, 400);
    assert.equal((await resolve({ turn: -1 })).status, 400);
    assert.equal((await resolve({ record: 'true' })).status, 400);
    assert.equal((await resolve({})).status, 200);

    const inject = (extra) =>
      call(ctx.base, '/api/worldbook/inject', {
        token: ctx.token,
        method: 'POST',
        body: { originKey: 'group:1', ...extra },
      });

    assert.equal((await inject({ entryIds: 'not-array' })).status, 400);
    assert.equal(
      (await inject({ entryIds: Array.from({ length: LIMITS.ENTRY_IDS + 1 }, (_, i) => `e${i}`) })).status,
      400
    );
    assert.equal((await inject({ turn: -1 })).status, 400);
    assert.equal(
      (await call(ctx.base, '/api/worldbook/inject', {
        token: ctx.token,
        method: 'POST',
        body: { entryIds: [] },
      })).status,
      400,
      '缺 originKey 应 400'
    );
    assert.equal((await inject({ entryIds: ['e1'], turn: 3 })).status, 200);
  } finally {
    await teardown(ctx);
  }
});

test('世界书 v2：类型不合法时拒绝（1 / "true" / 字符串 scope）', async () => {
  const u = new UnifiedMemory({ dbPath: ':memory:' });
  u.init();
  try {
    assert.throws(
      () => u.worldBookUpsert({ id: 'a', title: 't', content: 'c', recursive: 1 }),
      /recursive 必须是布尔值/
    );
    assert.throws(
      () => u.worldBookUpsert({ id: 'b', title: 't', content: 'c', allowMultipleInGroup: 'true' }),
      /必须是布尔值/
    );
    assert.throws(
      () => u.worldBookUpsert({ id: 'c', title: 't', content: 'c', maxRecursiveDepth: '3' }),
      /必须是整数/
    );
    assert.throws(
      () => u.worldBookUpsert({ id: 'd', title: 't', content: 'c', scope: { groups: 'not-array' } }),
      /必须是字符串数组/
    );
    assert.throws(
      () => u.worldBookUpsert({ id: 'e', title: 't', content: 'c', scope: [] }),
      /必须是对象/
    );
  } finally {
    u.close();
  }

  const ctx = await setup();
  try {
    const r = await call(ctx.base, '/api/worldbook/entry', {
      token: ctx.token,
      method: 'POST',
      body: { id: 'e1', title: '标题', content: '内容', recursive: 1 },
    });
    assert.equal(r.status, 400);
  } finally {
    await teardown(ctx);
  }
});

test('世界书 v2 字段（recursive / 冷却 / 互斥组）在 HTTP 边界被明确拒绝', async () => {
  const ctx = await setup();
  try {
    const cases = [
      { recursive: true },
      { cooldownTurns: 3 },
      { exclusiveGroup: 'g1' },
      { allowMultipleInGroup: true },
      { maxRecursiveDepth: 2 },
      { scope: { groups: ['1'] } },
      { scope: { speakerIds: ['qq:1'] } },
    ];
    for (const extra of cases) {
      const r = await call(ctx.base, '/api/worldbook/entry', {
        token: ctx.token,
        method: 'POST',
        body: { id: 'e1', title: '标题', content: '内容', ...extra },
      });
      assert.equal(r.status, 400, `${JSON.stringify(extra)} 应被拒绝`);
      assert.match(r.json.error, /不支持/);
    }
  } finally {
    await teardown(ctx);
  }
});

test('世界书：合法的 v1 条目（含 sessions 作用域）可以保存', async () => {
  const ctx = await setup();
  try {
    const r = await call(ctx.base, '/api/worldbook/entry', {
      token: ctx.token,
      method: 'POST',
      body: {
        id: 'e-ok',
        title: '设定',
        content: '阿露是猫',
        primaryKeywords: ['猫', '阿露'],
        constant: false,
        scope: { sessions: ['group:1'] },
        priority: 5,
      },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.entry.id, 'e-ok');
  } finally {
    await teardown(ctx);
  }
});

test('v2 拒绝发生在 service 层：CLI / 内部调用同样被挡（不只 HTTP）', () => {
  const u = new UnifiedMemory({ dbPath: ':memory:' });
  u.init();
  try {
    assert.throws(
      () => u.worldBookUpsert({ id: 'x', title: 't', content: 'c', cooldownTurns: 5 }),
      /不支持世界书 v2 字段.*cooldownTurns/
    );
    assert.throws(
      () => u.worldBookUpsert({ id: 'y', title: 't', content: 'c', scope: { blockGroups: ['1'] } }),
      /scope\.blockGroups/
    );
  } finally {
    u.close();
  }
});

test('世界书：历史 v2 条目可原样编辑，但不能把字段从默认改成非默认', () => {
  const u = new UnifiedMemory({ dbPath: ':memory:' });
  u.init();
  try {
    // 模拟旧版本已保存的 v2 条目（绕过 service 直接写，等价于历史数据）
    u.store.upsertWorldBookEntry({
      id: 'legacy',
      title: '旧标题',
      content: '旧内容',
      recursive: true,
      cooldownTurns: 2,
    });

    // 原样回传 v2 字段、只改标题 → 允许（否则历史条目永远无法编辑）
    const updated = u.worldBookUpsert({
      id: 'legacy',
      title: '新标题',
      content: '旧内容',
      recursive: true,
      cooldownTurns: 2,
    });
    assert.equal(updated.title, '新标题');

    // 把冷却改成另一个非默认值 → 仍拒绝
    assert.throws(
      () => u.worldBookUpsert({ id: 'legacy', title: '再改', content: '旧内容', cooldownTurns: 5 }),
      /cooldownTurns/
    );

    // 把 v2 字段清回默认 → 允许（清理不受限制）
    const cleared = u.worldBookUpsert({ id: 'legacy', title: '再改', content: '旧内容', cooldownTurns: 0 });
    assert.equal(cleared.cooldownTurns, 0);
  } finally {
    u.close();
  }
});

test('迁移路径：只允许迁移目录内的 social-v2.json（真实路径检查）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-path-'));
  const inside = path.join(root, 'inside');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(inside);
  fs.mkdirSync(outside);

  const good = path.join(inside, 'social-v2.json');
  fs.writeFileSync(good, '{}');
  const outsideFile = path.join(outside, 'social-v2.json');
  fs.writeFileSync(outsideFile, '{}');
  const wrongName = path.join(inside, 'other.json');
  fs.writeFileSync(wrongName, '{}');

  try {
    assert.equal(resolveMigrationPath(good, [inside]), fs.realpathSync(good));

    assert.throws(() => resolveMigrationPath(outsideFile, [inside]), /迁移目录/);
    assert.throws(
      () => resolveMigrationPath(path.join(inside, '..', 'outside', 'social-v2.json'), [inside]),
      /迁移目录/
    );
    assert.throws(() => resolveMigrationPath(wrongName, [inside]), /social-v2\.json/);
    assert.throws(
      () => resolveMigrationPath(path.join(inside, 'missing.json'), [inside]),
      /不存在/
    );

    // 符号链接：目录内的 social-v2.json 指向目录外 → 必须被真实路径检查挡住
    const sub = path.join(inside, 'sub');
    fs.mkdirSync(sub);
    const link = path.join(sub, 'social-v2.json');
    let symlinkOk = true;
    try {
      fs.symlinkSync(outsideFile, link);
    } catch {
      symlinkOk = false; // Windows 无权限时跳过（不算失败）
    }
    if (symlinkOk) {
      assert.throws(() => resolveMigrationPath(link, [inside]), /迁移目录/);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('迁移接口：目录内文件可迁移，目录外 403', async () => {
  const ctx = await setup();
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-outside-'));
  try {
    const good = path.join(ctx.dir, 'social-v2.json');
    fs.writeFileSync(
      good,
      JSON.stringify({ 'group:1': { activeTopics: [{ text: '迁移话题' }] } }),
      'utf8'
    );
    const ok = await call(ctx.base, '/api/migrate/socialv2', {
      token: ctx.token,
      method: 'POST',
      body: { path: good },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.created, 1);

    const outside = path.join(outsideDir, 'social-v2.json');
    fs.writeFileSync(outside, '{}', 'utf8');
    const denied = await call(ctx.base, '/api/migrate/socialv2', {
      token: ctx.token,
      method: 'POST',
      body: { path: outside },
    });
    assert.equal(denied.status, 403);
    assert.match(denied.json.error, /迁移目录/);
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
    await teardown(ctx);
  }
});

test('SQLite 能力自检：临时探测表不残留', () => {
  const u = new UnifiedMemory({ dbPath: ':memory:' });
  u.init();
  try {
    const row = u.store.db
      .prepare("SELECT name FROM temp.sqlite_master WHERE name = '__umem_cap_probe'")
      .get();
    assert.equal(row, undefined, '探测用虚拟表必须被清理');
    const v = u.store.db.prepare('SELECT sqlite_version() AS v').get().v;
    const [major, minor] = String(v).split('.').map(Number);
    assert.ok(major > 3 || (major === 3 && minor >= 43), `SQLite ${v} 应 >= 3.43`);
  } finally {
    u.close();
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
