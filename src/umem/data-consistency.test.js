// data-consistency.test.js
// 第一批修复的专项回归：事务原子性、去重语义、重写语义、结构迁移。
// 直接 `node src/umem/data-consistency.test.js` 运行（不用 node --test，沙箱下会 EPERM）。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { UnifiedMemory } from './service.js';
import { Store } from './store.js';
import { migrateFromSocialV2 } from './migrate.js';
import { tokenize } from '../memory/tokenize.js';

const FIXED_NOW = 1_700_000_000_000;

function makeU(now = () => FIXED_NOW) {
  const u = new UnifiedMemory({ dbPath: ':memory:', now });
  u.store.init();
  return u;
}

/**
 * 故障注入：让指定的 SQL 抛错，验证调用方是否回滚。
 * 只在测试里用 monkey-patch，不改生产代码。
 */
function injectFailure(store, match) {
  const original = store.db.prepare.bind(store.db);
  store.db.prepare = (sql) => {
    if (match(String(sql))) throw new Error('注入失败');
    return original(sql);
  };
  return () => {
    store.db.prepare = original;
  };
}

function ftsRowIds(store, text) {
  const tokens = tokenize(text);
  if (!tokens) return [];
  return store.db
    .prepare('SELECT rowid FROM memory_fts WHERE memory_fts MATCH ?')
    .all(tokens)
    .map((row) => row.rowid);
}

function countMemory(store) {
  return store.db.prepare('SELECT COUNT(*) AS c FROM memory').get().c;
}

function auditActions(store) {
  return store.listAudit(200).map((row) => row.action);
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ── 1. 事务原子性 ────────────────────────────────────────────────

test('remember：FTS 写入失败时主表与审计整体回滚', () => {
  const u = makeU();
  const restore = injectFailure(u.store, (sql) => sql.includes('INSERT INTO memory_fts'));
  assert.throws(() => u.store.remember({ kind: 'note', author: 'ai', text: '回滚测试' }), /注入失败/);
  restore();

  assert.equal(countMemory(u.store), 0, '主表不应留下半条记录');
  assert.deepEqual(ftsRowIds(u.store, '回滚测试'), [], 'FTS 不应留下孤儿索引');
  assert.equal(auditActions(u.store).filter((a) => a === 'remember').length, 0, '审计应一起回滚');
  u.close();
});

test('remember：审计写入失败时主表与 FTS 一起回滚', () => {
  const u = makeU();
  const restore = injectFailure(u.store, (sql) => sql.includes('INSERT INTO audit'));
  assert.throws(() => u.store.remember({ kind: 'note', author: 'ai', text: '审计回滚' }), /注入失败/);
  restore();

  assert.equal(countMemory(u.store), 0);
  assert.deepEqual(ftsRowIds(u.store, '审计回滚'), []);
  u.close();
});

test('service.remember：内层 store 事务不重复 BEGIN（可重入）', () => {
  const u = makeU();
  const mem = u.remember({ kind: 'note', author: 'ai', text: '可重入事务', originKind: 'group' });
  assert.ok(mem.id > 0);
  // 外层事务里再嵌套一次，不能报 "cannot start a transaction within a transaction"
  const nested = u.store.transaction(() => u.store.remember({ kind: 'note', author: 'ai', text: '嵌套' }));
  assert.ok(nested.id > 0);
  u.close();
});

test('forget：主表删除失败时 FTS 删除回滚，记忆仍可检索', () => {
  const u = makeU();
  const mem = u.remember({ kind: 'note', author: 'ai', text: '遗忘回滚测试', originKind: 'group' });
  assert.equal(u.recall({ as: 'qq:1', query: '遗忘回滚' }).items.length, 1);

  const restore = injectFailure(u.store, (sql) => sql === 'DELETE FROM memory WHERE id = ?');
  assert.throws(() => u.store.forget(mem.id), /注入失败/);
  restore();

  assert.ok(u.store.getMemory(mem.id), '主表记录应仍在');
  assert.equal(u.recall({ as: 'qq:1', query: '遗忘回滚' }).items.length, 1, 'FTS 不应被删掉');
  u.close();
});

test('purgeExpired：删除失败回滚；空列表不写审计', () => {
  const u = makeU();
  const expired = u.store.remember({
    kind: 'thought',
    author: 'ai',
    text: '过期回滚',
    expiresAt: FIXED_NOW - 1000,
  });
  assert.ok(expired.id > 0);
  assert.equal(auditActions(u.store).filter((a) => a === 'purge').length, 0, '空列表不发审计');

  const restore = injectFailure(u.store, (sql) => sql.startsWith('DELETE FROM memory WHERE id IN'));
  assert.throws(() => u.store.purgeExpired(), /注入失败/);
  restore();
  assert.ok(u.store.getMemory(expired.id), '失败后记录应仍在');
  assert.deepEqual(ftsRowIds(u.store, '过期回滚').length, 1, 'FTS 应随事务回滚');
  assert.equal(auditActions(u.store).filter((a) => a === 'purge').length, 0);

  const n = u.store.purgeExpired();
  assert.equal(n, 1);
  assert.equal(u.store.getMemory(expired.id), null);
  assert.equal(auditActions(u.store).filter((a) => a === 'purge').length, 1);
  assert.equal(u.store.purgeExpired(), 0, '第二次没有可删的');
  assert.equal(auditActions(u.store).filter((a) => a === 'purge').length, 1, '无删除时不新增审计');
  u.close();
});

// ── 2. 去重语义与唯一索引一致 ────────────────────────────────────

test('去重：同一来源 + 不同 subject 不得撞唯一约束', () => {
  const u = makeU();
  const a = u.remember({ kind: 'note', author: 'ai', subject: 'self', text: '同一句话', originKey: 'group:1', originKind: 'group' });
  // 旧索引是 (origin_key, kind, text)，这条会被错挡成 500
  const b = u.remember({ kind: 'note', author: 'ai', subject: 'name:张三', text: '同一句话', originKey: 'group:1', originKind: 'group' });
  assert.notEqual(a.id, b.id, 'subject 不同 = 两条不同记忆');
  assert.equal(countMemory(u.store), 2);
  u.close();
});

test('去重：不同来源、同 subject 同正文合并为一条，敏感度取最大', () => {
  const u = makeU();
  const a = u.remember({ kind: 'note', author: 'ai', subject: 'self', text: '跨会话同一条', originKey: 'group:1', originKind: 'group', sensitivity: 0 });
  const b = u.remember({ kind: 'note', author: 'ai', subject: 'self', text: '跨会话同一条', originKey: 'private:9', originKind: 'private', sensitivity: 2 });

  assert.equal(a.id, b.id, '应命中同一条');
  assert.equal(countMemory(u.store), 1);
  assert.equal(b.sensitivity, 2, '敏感度绝不降级');
  assert.equal(b.originKey, 'private:9', '来源刷新为最新会话');
  u.close();
});

test('去重键与唯一索引一致：应用层查得到时，数据库层也必须允许', () => {
  const u = makeU();
  const first = u.remember({ kind: 'fact', author: 'ai', subject: 'self', text: '唯一键一致性', originKey: 'group:7', originKind: 'group' });
  // 直接走数据库确认索引存在且命中
  const row = u.store.db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='uq_memory_kind_subject_text'")
    .get();
  assert.ok(row, '新唯一索引应已创建');
  const legacy = u.store.db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='uq_memory_origin_kind_text'")
    .get();
  assert.equal(legacy, undefined, '旧索引应已删除');

  // 同键再写一次必须命中而不是抛约束错误
  const again = u.remember({ kind: 'fact', author: 'ai', subject: 'self', text: '唯一键一致性', originKey: 'group:8', originKind: 'group' });
  assert.equal(again.id, first.id);
  u.close();
});

// ── 3. 重新写入语义：active / archived / expired / deleted ──────

test('重写语义：active 记录被更新但不改状态', () => {
  const u = makeU();
  const mem = u.remember({ kind: 'note', author: 'ai', text: '活跃重写', originKey: 'group:1', originKind: 'group' });
  const again = u.remember({ kind: 'note', author: 'ai', text: '活跃重写', originKey: 'group:2', originKind: 'group' });
  assert.equal(again.id, mem.id);
  assert.equal(again.status, 'active');
  u.close();
});

test('重写语义：archived 记录重新写入后重新激活', () => {
  const u = makeU();
  const mem = u.remember({ kind: 'topic', author: 'ai', text: '普通话题内容', originKey: 'group:1', originKind: 'group' });
  u.store.db.prepare("UPDATE memory SET status='archived' WHERE id=?").run(mem.id);
  assert.equal(u.recall({ as: 'qq:1' }).items.length, 0, '归档后不应被召回');

  const again = u.remember({ kind: 'topic', author: 'ai', text: '普通话题内容', originKey: 'group:1', originKind: 'group' });
  assert.equal(again.id, mem.id);
  assert.equal(again.status, 'active', '重新出现应重新激活');
  assert.equal(u.recall({ as: 'qq:1' }).items.length, 1);
  u.close();
});

test('重写语义：已过期记录重新写入后续期并重新可见', () => {
  let now = FIXED_NOW;
  const u = makeU(() => now);
  const mem = u.store.remember({ kind: 'thought', author: 'ai', text: '过期待办', expiresAt: now + 1000 });
  now = FIXED_NOW + 60_000; // 过期
  assert.equal(u.recall({ as: 'qq:1' }).items.length, 0, '过期后不可见');

  const again = u.store.remember({ kind: 'thought', author: 'ai', text: '过期待办' });
  assert.equal(again.id, mem.id);
  assert.equal(again.status, 'active');
  assert.ok(again.expires_at > now, '过期的 thought 重写后应按默认 TTL 续期');
  assert.equal(u.recall({ as: 'qq:1' }).items.length, 1, '续期后重新可见');
  u.close();
});

test('重写语义：软删除记录不会被重新写入复活', () => {
  const u = makeU();
  const mem = u.remember({ kind: 'note', author: 'ai', text: '已删除记忆', originKey: 'group:1', originKind: 'group' });
  u.store.db.prepare("UPDATE memory SET status='deleted' WHERE id=?").run(mem.id);

  const again = u.remember({ kind: 'note', author: 'ai', text: '已删除记忆', originKey: 'group:1', originKind: 'group' });
  assert.notEqual(again.id, mem.id, '应新建一行，而不是复活旧行');
  const old = u.store.db.prepare('SELECT status FROM memory WHERE id = ?').get(mem.id);
  assert.equal(old.status, 'deleted', '旧行必须保持 deleted');
  u.close();
});

// ── 4. 结构迁移 ─────────────────────────────────────────────────

test('迁移：旧索引 + 重复行被合并，旧索引删除、新索引建立', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-mig-'));
  const dbPath = path.join(dir, 'legacy.db');

  // 造一个「旧结构」的库：旧唯一索引 + 三条 (kind,subject,text) 相同的行（来源不同）
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      subject TEXT NOT NULL DEFAULT 'self',
      author TEXT NOT NULL,
      text TEXT NOT NULL,
      sensitivity INTEGER NOT NULL DEFAULT 0,
      origin_key TEXT, origin_kind TEXT, evidence TEXT, evidence_ref TEXT, extra TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_used_at INTEGER,
      expires_at INTEGER, status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE UNIQUE INDEX uq_memory_origin_kind_text
      ON memory(origin_key, kind, text) WHERE origin_key IS NOT NULL;
    CREATE VIRTUAL TABLE memory_fts USING fts5(
      text_tokens, content='', contentless_delete=1, tokenize='unicode61'
    );
  `);
  const ins = raw.prepare(`
    INSERT INTO memory (kind, subject, author, text, sensitivity, origin_key, origin_kind, created_at, updated_at, status)
    VALUES ('impression', 'name:张三', 'ai', '他特别爱较真', ?, ?, 'private', ?, ?, 'active')
  `);
  ins.run(0, 'group:1', 1000, 2000);
  ins.run(2, 'private:9', 1500, 3000);
  ins.run(1, null, 500, 2500);
  for (const id of [1, 2, 3]) {
    raw.prepare('INSERT INTO memory_fts(rowid, text_tokens) VALUES (?, ?)').run(id, tokenize('他特别爱较真'));
  }
  raw.close();

  const store = new Store({ dbPath, now: () => FIXED_NOW });
  store.init();

  const rows = store.db.prepare('SELECT * FROM memory').all();
  assert.equal(rows.length, 1, '重复行应合并为一条');
  const merged = rows[0];
  assert.equal(merged.id, 1, '保留 id 最小的一行');
  assert.equal(merged.sensitivity, 2, '敏感度取最大');
  assert.equal(merged.created_at, 500, 'created_at 取最早');
  assert.equal(merged.updated_at, 3000, 'updated_at 取最晚');
  assert.equal(merged.origin_key, 'group:1', 'origin 优先保留行自身的值');
  assert.equal(merged.status, 'active');

  const oldIndex = store.db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='uq_memory_origin_kind_text'")
    .get();
  assert.equal(oldIndex, undefined, '旧索引必须删除');
  const newIndex = store.db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='uq_memory_kind_subject_text'")
    .get();
  assert.ok(newIndex, '新索引必须建立');

  assert.equal(store.searchMemories({ query: '较真' }).length, 1, '索引只保留一条且可检索');
  assert.equal(ftsRowIdsRaw(store).length, 1, '多余的 FTS 行应被清理');

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('迁移：已执行过的迁移不会重复执行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-mig2-'));
  const dbPath = path.join(dir, 'db.sqlite');
  const s1 = new Store({ dbPath, now: () => FIXED_NOW });
  s1.init();
  const applied = s1.db.prepare('SELECT id FROM schema_migration ORDER BY id').all();
  assert.deepEqual(
    applied.map((row) => row.id),
    ['2026-10-23-01-memory-dedup-key', '2026-10-24-02-merge-hardening']
  );
  s1.close();

  const s2 = new Store({ dbPath, now: () => FIXED_NOW });
  s2.init();
  assert.equal(s2.db.prepare('SELECT COUNT(*) AS c FROM schema_migration').get().c, 2);
  s2.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('旧迁移已执行后升级：02 迁移仍会执行并修复残留重复', () => {
  const { dir, dbPath } = makeLegacyDb([
    { origin_key: 'group:1', expires_at: FIXED_NOW + 1000 },
    { origin_key: 'group:2', expires_at: null },
  ]);

  // 模拟「旧版本已经跑过 01」：手工写迁移记录（表可能还没建）
  const raw = new DatabaseSync(dbPath);
  raw.exec(
    'CREATE TABLE IF NOT EXISTS schema_migration (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)'
  );
  raw
    .prepare('INSERT INTO schema_migration (id, applied_at) VALUES (?, ?)')
    .run('2026-10-23-01-memory-dedup-key', FIXED_NOW);
  raw.close();

  const store = new Store({ dbPath, now: () => FIXED_NOW });
  store.init();
  try {
    const ids = store.db
      .prepare('SELECT id FROM schema_migration ORDER BY id')
      .all()
      .map((row) => row.id);
    assert.deepEqual(ids, [
      '2026-10-23-01-memory-dedup-key',
      '2026-10-24-02-merge-hardening',
    ]);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM memory').get().c, 1, '残留重复应被合并');

    const report = store.migrationReports['2026-10-24-02-merge-hardening'];
    assert.equal(report.mergedGroups, 1);
    assert.equal(report.mergedRows, 1);

    // 新策略：有限 TTL（未来）优先于 NULL
    const row = store.db.prepare('SELECT * FROM memory').get();
    assert.equal(row.expires_at, FIXED_NOW + 1000);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function ftsRowIdsRaw(store) {
  try {
    return store.db.prepare('SELECT rowid FROM memory_fts').all();
  } catch {
    return [];
  }
}

// ── 5. expiresAt 显式清除（null vs 未提供）──────────────────────

test('expiresAt:null 明确清除过期时间（active / expired / archived）', () => {
  let now = FIXED_NOW;
  const u = makeU(() => now);

  const active = u.store.remember({ kind: 'note', author: 'ai', text: '有期限', expiresAt: now + 10_000 });
  assert.equal(active.expires_at, now + 10_000);

  const cleared = u.store.remember({ kind: 'note', author: 'ai', text: '有期限', expiresAt: null });
  assert.equal(cleared.id, active.id);
  assert.equal(cleared.expires_at, null, 'null 应清除过期时间');

  // 未提供 → 沿用已有过期时间
  u.store.remember({ kind: 'note', author: 'ai', text: '保留期限', expiresAt: now + 10_000 });
  const kept = u.store.remember({ kind: 'note', author: 'ai', text: '保留期限' });
  assert.equal(kept.expires_at, now + 10_000);

  // expired → 显式 null 清除并重新可见
  now = FIXED_NOW + 60_000;
  const expired = u.store.remember({ kind: 'thought', author: 'ai', text: '过期念头', expiresAt: now - 1000 });
  const renewed = u.store.remember({ kind: 'thought', author: 'ai', text: '过期念头', expiresAt: null });
  assert.equal(renewed.expires_at, null);
  assert.ok(u.recall({ as: 'qq:1' }).items.some((m) => m.id === expired.id));

  // archived → 重新激活 + 清除
  u.store.db.prepare("UPDATE memory SET status='archived', expires_at=? WHERE id=?").run(now + 5000, active.id);
  const back = u.store.remember({ kind: 'note', author: 'ai', text: '有期限', expiresAt: null });
  assert.equal(back.status, 'active');
  assert.equal(back.expires_at, null);
  u.close();
});

// ── 6. 迁移合并：expires / 冲突 / 回滚 ───────────────────────────

function makeLegacyDb(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-legacy-'));
  const dbPath = path.join(dir, 'legacy.db');
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL, subject TEXT NOT NULL DEFAULT 'self', author TEXT NOT NULL,
      text TEXT NOT NULL, sensitivity INTEGER NOT NULL DEFAULT 0,
      origin_key TEXT, origin_kind TEXT, evidence TEXT, evidence_ref TEXT, extra TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_used_at INTEGER,
      expires_at INTEGER, status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE UNIQUE INDEX uq_memory_origin_kind_text
      ON memory(origin_key, kind, text) WHERE origin_key IS NOT NULL;
    CREATE VIRTUAL TABLE memory_fts USING fts5(
      text_tokens, content='', contentless_delete=1, tokenize='unicode61'
    );
  `);
  const ins = raw.prepare(`
    INSERT INTO memory (kind, subject, author, text, sensitivity, origin_key, origin_kind,
                        evidence, evidence_ref, extra, created_at, updated_at, expires_at, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  let i = 0;
  for (const r of rows) {
    i += 1;
    ins.run(
      r.kind ?? 'impression',
      r.subject ?? 'name:张三',
      r.author ?? 'ai',
      r.text ?? '他特别爱较真',
      r.sensitivity ?? 0,
      r.origin_key ?? null,
      r.origin_kind ?? null,
      r.evidence ?? null,
      r.evidence_ref ?? null,
      r.extra ?? null,
      r.created_at ?? FIXED_NOW,
      r.updated_at ?? FIXED_NOW,
      r.expires_at ?? null,
      r.status ?? 'active'
    );
    raw.prepare('INSERT INTO memory_fts(rowid, text_tokens) VALUES (?, ?)').run(
      i,
      tokenize(r.text ?? '他特别爱较真')
    );
  }
  raw.close();
  return { dir, dbPath };
}

test('迁移合并：expires 策略为「未来优先、有限 TTL 不因 NULL 而永久」', () => {
  const { dir, dbPath } = makeLegacyDb([
    { origin_key: 'group:1', expires_at: null },
    { origin_key: 'group:2', expires_at: FIXED_NOW - 1000 },
    { origin_key: 'group:3', expires_at: FIXED_NOW + 100_000 },
  ]);

  const store = new Store({ dbPath, now: () => FIXED_NOW });
  store.init();
  try {
    const rows = store.db.prepare('SELECT * FROM memory').all();
    assert.equal(rows.length, 1);
    assert.equal(
      rows[0].expires_at,
      FIXED_NOW + 100_000,
      '存在未过期时间时取最晚的未过期时间，NULL 不能把它变成永久'
    );
    assert.equal(store.listMemories().length, 1, '合并后的 active 记录必须可见');
    assert.equal(
      store.migrationReports['2026-10-23-01-memory-dedup-key'].expiresPolicies['future-max'],
      1
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移合并：全 NULL / 全过期 / archived 组合的 expires 策略', () => {
  // A. 全部 NULL → 永久，策略 all-null
  {
    const { dir, dbPath } = makeLegacyDb([
      { origin_key: 'group:1', expires_at: null },
      { origin_key: 'group:2', expires_at: null },
    ]);
    const store = new Store({ dbPath, now: () => FIXED_NOW });
    store.init();
    const row = store.db.prepare('SELECT * FROM memory').get();
    assert.equal(row.expires_at, null);
    assert.equal(
      store.migrationReports['2026-10-23-01-memory-dedup-key'].expiresPolicies['all-null'],
      1
    );
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // B. 全部已过期 → 取最晚的过期时间，策略 expired-max
  {
    const { dir, dbPath } = makeLegacyDb([
      { origin_key: 'group:1', expires_at: FIXED_NOW - 5000 },
      { origin_key: 'group:2', expires_at: FIXED_NOW - 1000 },
    ]);
    const store = new Store({ dbPath, now: () => FIXED_NOW });
    store.init();
    const row = store.db.prepare('SELECT * FROM memory').get();
    assert.equal(row.expires_at, FIXED_NOW - 1000);
    assert.equal(
      store.migrationReports['2026-10-23-01-memory-dedup-key'].expiresPolicies['expired-max'],
      1
    );
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // C. archived + 未来过期 → 结果 active 且保留未来时间
  {
    const { dir, dbPath } = makeLegacyDb([
      { origin_key: 'group:1', status: 'archived', expires_at: null },
      { origin_key: 'group:2', status: 'active', expires_at: FIXED_NOW + 50_000 },
    ]);
    const store = new Store({ dbPath, now: () => FIXED_NOW });
    store.init();
    const row = store.db.prepare('SELECT * FROM memory').get();
    assert.equal(row.status, 'active');
    assert.equal(row.expires_at, FIXED_NOW + 50_000);
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移合并：字段冲突写入审计，不静默丢弃', () => {
  const { dir, dbPath } = makeLegacyDb([
    {
      origin_key: 'group:1',
      evidence: '证据A',
      evidence_ref: 'ref-A',
      extra: JSON.stringify({ a: 1, x: 1 }),
      created_at: FIXED_NOW - 5000,
      updated_at: FIXED_NOW - 100,
    },
    {
      origin_key: 'group:2',
      evidence: '证据B',
      evidence_ref: 'ref-B',
      extra: JSON.stringify({ a: 2, b: 2 }),
      created_at: FIXED_NOW - 9000,
      updated_at: FIXED_NOW,
    },
  ]);

  const store = new Store({ dbPath, now: () => FIXED_NOW });
  store.init();
  try {
    const rows = store.db.prepare('SELECT * FROM memory').all();
    assert.equal(rows.length, 1, '合并前后行数：2 → 1');
    const merged = rows[0];

    // 保留行优先，但缺的键不能丢
    const extra = JSON.parse(merged.extra);
    assert.equal(extra.a, 1, '保留行的值优先');
    assert.equal(extra.x, 1);
    assert.equal(extra.b, 2, '另一行的独有键必须保留');

    // 冲突必须有审计痕迹，但审计里不能出现原文（只留字段名 / 长度 / 指纹 / 来源 id）
    const mergeAudit = store.listAudit(50).filter((a) => a.action === 'migration-merge');
    assert.equal(mergeAudit.length, 1, '应写一条合并审计');
    const detail = JSON.parse(mergeAudit[0].detail);
    assert.equal(detail.mergedIds.length, 1);
    assert.equal(detail.conflicts.origin_key.count, 2);
    assert.equal(detail.conflicts.origin_key.hashes.length, 2);
    assert.equal(detail.conflicts.origin_key.hashes[0].length, 12, '审计只存指纹，不存原文');
    assert.equal(detail.conflicts.evidence.count, 2);
    assert.ok(Array.isArray(detail.conflicts.evidence.lengths));
    assert.equal(detail.conflicts.extra.keys.includes('a'), true);
    assert.equal(detail.conflicts.extra.count, 1);
    assert.ok(detail.expiresPolicy, '审计里要记录采用的过期策略');

    // ★ 审计不得复制完整 evidence / evidenceRef / extra 值
    assert.equal(mergeAudit[0].detail.includes('证据A'), false);
    assert.equal(mergeAudit[0].detail.includes('证据B'), false);
    assert.equal(mergeAudit[0].detail.includes('ref-A'), false);
    assert.equal(mergeAudit[0].detail.includes('"a":'), false);

    const report = store.migrationReports['2026-10-23-01-memory-dedup-key'];
    assert.equal(report.mergedGroups, 1);
    assert.equal(report.mergedRows, 1);
    assert.equal(report.conflicts, 1);
    assert.equal(report.expiresPolicies['all-null'], 1);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移失败整体回滚：不留半合并状态，修复后可重跑', () => {
  const { dir, dbPath } = makeLegacyDb([
    { origin_key: 'group:1' },
    { origin_key: 'group:2' },
  ]);

  const store = new Store({ dbPath, now: () => FIXED_NOW });
  const original = store.db.prepare.bind(store.db);
  store.db.prepare = (sql) => {
    if (String(sql).includes('SET sensitivity = ?')) throw new Error('注入失败');
    return original(sql);
  };

  assert.throws(() => store.init(), /注入失败/);

  // 回滚后：数据没变、迁移没记账
  const rowsAfterFail = store.db.prepare('SELECT * FROM memory').all();
  assert.equal(rowsAfterFail.length, 2, '失败后不能留下半合并状态');
  const applied = store.db.prepare('SELECT id FROM schema_migration').all();
  assert.equal(applied.length, 0, '失败的迁移不应记账');

  // 恢复后重跑成功
  store.db.prepare = original;
  store.init();
  assert.equal(store.db.prepare('SELECT * FROM memory').all().length, 1);
  assert.equal(store.db.prepare('SELECT id FROM schema_migration').all().length, 2);

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 7. social-v2 迁移：subject / status 语义 ─────────────────────

function writeSocial(dir, obj) {
  const file = path.join(dir, 'social-v2.json');
  fs.writeFileSync(file, JSON.stringify(obj), 'utf8');
  return file;
}

test('migrate：同 origin 同文本、不同 subject 必须各自保留', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-migrate-'));
  const u = makeU();
  const file = writeSocial(dir, {
    'group:1': {
      memberImpressions: {
        张三: { text: '他特别爱较真' },
        李四: { text: '他特别爱较真' },
      },
    },
  });

  const result = migrateFromSocialV2(u, file);
  assert.equal(result.created, 2, '两个成员的同文本印象是两条记忆');
  assert.equal(result.imported, 2);
  assert.equal(result.actualNew, 2);

  const rows = u.store.listMemories();
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((r) => r.subject).sort(),
    ['name:张三', 'name:李四']
  );
  u.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('migrate：deleted 行不阻挡重新导入（且不复活旧行）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-migrate-'));
  const u = makeU();
  const file = writeSocial(dir, { 'group:9': { activeTopics: [{ text: '旧话题' }] } });

  const first = migrateFromSocialV2(u, file);
  assert.equal(first.created, 1);

  const existing = u.store.listMemories()[0];
  u.store.db.prepare("UPDATE memory SET status='deleted' WHERE id=?").run(existing.id);

  const second = migrateFromSocialV2(u, file);
  assert.equal(second.created, 1, 'deleted 不算已存在，应新建一条');
  assert.equal(second.skipped, 0);

  const rows = u.store.db.prepare('SELECT id, status FROM memory ORDER BY id').all();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].status, 'deleted', '旧行必须保持 deleted');
  assert.equal(rows[1].status, 'active');
  u.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('migrate：archived 行重新导入会重新激活，而不是被跳过', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-migrate-'));
  const u = makeU();
  const file = writeSocial(dir, { 'group:8': { activeTopics: [{ text: '归档话题' }] } });

  migrateFromSocialV2(u, file);
  const existing = u.store.listMemories()[0];
  u.store.db.prepare("UPDATE memory SET status='archived' WHERE id=?").run(existing.id);

  const second = migrateFromSocialV2(u, file);
  assert.equal(second.reactivated, 1, 'archived 不算已存在，应重新激活');
  assert.equal(second.created, 0);
  assert.equal(second.skipped, 0);

  const row = u.store.getMemory(existing.id);
  assert.equal(row.status, 'active');
  u.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('migrate：重复执行计数准确（skipped / imported / actualNew）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-migrate-'));
  const u = makeU();
  const file = writeSocial(dir, {
    'group:7': {
      activeTopics: [{ text: '话题一' }],
      pendingThoughts: [{ text: '念头一' }],
      memberImpressions: { 王五: { text: '他挺靠谱' } },
    },
  });

  const first = migrateFromSocialV2(u, file);
  assert.equal(first.created, 3);
  assert.equal(first.imported, first.created + first.reactivated);
  assert.equal(first.actualNew, first.created);

  const second = migrateFromSocialV2(u, file);
  assert.equal(second.created, 0);
  assert.equal(second.imported, 0);
  assert.equal(second.skipped, 3, '第二次全部应命中 active 而跳过');
  assert.equal(second.actualNew, 0);
  assert.equal(u.store.listMemories().length, 3, '重复执行不能翻倍');

  u.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('migrate：已过期但 active 的记录会续期，而不是被跳过', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-migrate-'));
  const u = makeU(() => FIXED_NOW);
  const file = writeSocial(dir, { 'group:5': { pendingThoughts: [{ text: '过期念头' }] } });

  migrateFromSocialV2(u, file);
  const existing = u.store.db.prepare('SELECT * FROM memory').get();
  // 手工把过期时间改到过去，模拟「active 但已过期」
  u.store.db
    .prepare('UPDATE memory SET expires_at = ? WHERE id = ?')
    .run(FIXED_NOW - 1000, existing.id);

  const second = migrateFromSocialV2(u, file);
  assert.equal(second.skipped, 0, '过期的 active 不算已存在');
  assert.equal(second.renewed, 1, '应交给 remember() 续期');
  assert.equal(second.created, 0);
  assert.equal(second.imported, 1);

  const row = u.store.getMemory(existing.id);
  assert.ok(row.expires_at > FIXED_NOW, '续期后应有新的过期时间');

  // 再跑一次：现在未过期了，应跳过
  const third = migrateFromSocialV2(u, file);
  assert.equal(third.skipped, 1);
  assert.equal(third.renewed, 0);

  u.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 8. Social-v2 整体事务 / 审计幂等 / 持久报告 ────────────────

test('migrate：整体事务——中途失败回滚 memory/FTS/audit，修复后重试成功', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-tx-'));
  const u = makeU();
  const file = writeSocial(dir, {
    'group:1': {
      activeTopics: [{ text: '事务话题甲' }, { text: '事务话题乙' }, { text: '事务话题丙' }],
    },
  });
  const auditBefore = u.store.listAudit(500).length;

  const original = u.remember.bind(u);
  let calls = 0;
  u.remember = (input, opts) => {
    calls += 1;
    if (calls === 2) throw new Error('注入失败');
    return original(input, opts);
  };

  assert.throws(() => migrateFromSocialV2(u, file), /注入失败/);
  assert.equal(countMemory(u.store), 0, '三条必须整体回滚');
  assert.equal(u.store.searchMemories({ query: '事务话题' }).length, 0, 'FTS 不应残留');
  assert.equal(u.store.listAudit(500).length, auditBefore, 'audit 也必须一起回滚');

  // 修复故障后重试：完整导入
  u.remember = original;
  const result = migrateFromSocialV2(u, file);
  assert.equal(result.created, 3);
  assert.equal(result.imported, 3);
  assert.equal(u.store.searchMemories({ query: '事务话题' }).length, 3);

  u.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('repair 审计幂等：重复 repair 不追加相同 migration-audit，新条目仍登记', () => {
  const { dir, dbPath } = makeLegacyDb([
    { origin_key: 'group:1' },
    { origin_key: 'group:2' },
    { kind: 'note', subject: 'self', text: '敏感永久', sensitivity: 2, origin_key: 'group:9' },
  ]);
  const store = new Store({ dbPath, now: () => FIXED_NOW });
  store.init();
  try {
    const auditCount = () =>
      store.listAudit(500).filter((row) => row.action === 'migration-audit').length;
    const before = auditCount();
    assert.equal(before, 1, '01 写一条、02 去重后仍应只有 1 条');

    const snapshot = () =>
      JSON.stringify(
        store.db
          .prepare('SELECT id, kind, text, sensitivity, expires_at, status FROM memory ORDER BY id')
          .all()
      );
    const rowsBefore = snapshot();

    store.repairMemoryDedup();
    store.repairMemoryDedup();
    assert.equal(auditCount(), before, '重复 repair 不得追加相同审计');
    assert.equal(snapshot(), rowsBefore, '数据合并结果必须幂等');

    // 新出现的敏感永久条目仍要被登记
    store.remember({ kind: 'note', author: 'ai', text: '新的敏感永久', sensitivity: 2 });
    store.repairMemoryDedup();
    assert.equal(auditCount(), before + 1, '新条目应被记录一次');
    store.repairMemoryDedup();
    assert.equal(auditCount(), before + 1, '再次 repair 不再重复登记');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移报告持久化：重启可读、无冲突合并也记录 expiresPolicy、02 与 cli-repair 可区分', () => {
  const { dir, dbPath } = makeLegacyDb([{}, {}]); // 完全相同的两行 → 无字段冲突
  const s1 = new Store({ dbPath, now: () => FIXED_NOW });
  s1.init();
  try {
    const rep = s1.migrationReports['2026-10-23-01-memory-dedup-key'];
    assert.ok(rep, '01 报告应在内存视图中');
    assert.equal(rep.mergedGroups, 1);
    assert.equal(rep.expiresPolicies['all-null'], 1);
    assert.equal(rep.groups.length, 1, '每个实际合并组都要有一条策略记录');
    assert.equal(rep.groups[0].expiresPolicy, 'all-null');
    assert.deepEqual(rep.groups[0].conflictFields, [], '无字段冲突');
    assert.equal(
      s1.listAudit(200).filter((row) => row.action === 'migration-merge').length,
      0,
      '无冲突时不写 migration-merge 审计'
    );
  } finally {
    s1.close();
  }

  // 重启后仍能读取报告
  const s2 = new Store({ dbPath, now: () => FIXED_NOW });
  s2.init();
  try {
    const rep = s2.migrationReports['2026-10-23-01-memory-dedup-key'];
    assert.ok(rep, '重启后应从 migration_report 表回填');
    assert.equal(rep.mergedGroups, 1);
    assert.equal(rep.expiresPolicies['all-null'], 1);
    assert.ok(rep.runAt > 0, '报告应带执行时间');

    // repair 报告与迁移报告可区分；重复 repair 不重复造报告
    const n0 = s2.listMigrationReports(50).length;
    s2.repairMemoryDedup();
    const n1 = s2.listMigrationReports(50).length;
    assert.equal(n1, n0 + 1, '第一次 cli repair 应留一条报告');
    assert.equal(s2.migrationReports['cli-repair'].mergedGroups, 0);

    s2.repairMemoryDedup();
    assert.equal(s2.listMigrationReports(50).length, n1, '重复 repair 不重复造相同报告');

    const ids = s2.listMigrationReports(50).map((r) => r.migrationId);
    assert.ok(ids.includes('2026-10-23-01-memory-dedup-key'));
    assert.ok(ids.includes('2026-10-24-02-merge-hardening'));
    assert.ok(ids.includes('cli-repair'));
  } finally {
    s2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── runner ──────────────────────────────────────────────────────

let passed = 0;
const failures = [];
for (const t of tests) {
  try {
    t.fn();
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
