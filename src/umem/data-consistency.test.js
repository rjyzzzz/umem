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
  const applied = s1.db.prepare('SELECT id FROM schema_migration').all();
  assert.equal(applied.length, 1);
  assert.equal(applied[0].id, '2026-10-23-01-memory-dedup-key');
  s1.close();

  const s2 = new Store({ dbPath, now: () => FIXED_NOW });
  s2.init();
  assert.equal(s2.db.prepare('SELECT COUNT(*) AS c FROM schema_migration').get().c, 1);
  s2.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function ftsRowIdsRaw(store) {
  try {
    return store.db.prepare('SELECT rowid FROM memory_fts').all();
  } catch {
    return [];
  }
}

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
