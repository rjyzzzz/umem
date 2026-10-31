// umem/storage/db —— 唯一打开连接、读取 canonical schema、能力自检的位置。
//
// 架构规则 R6：只有 storage/** 可以直接 `new DatabaseSync()`；
// schema.sql 仍然只在 src/umem/schema.sql（SQL 不能 re-export，见计划书 D12）。
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

export function openDatabase(dbPath = ':memory:') {
  return new DatabaseSync(dbPath);
}

/** 读取唯一 canonical schema.sql（相对本文件 → ../schema.sql）。 */
export function canonicalSchemaSql() {
  return readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
}

export function applyCanonicalSchema(db) {
  db.exec(canonicalSchemaSql());
  return db;
}

/**
 * SQLite 能力自检：FTS5 + contentless_delete（>= 3.43）。
 * 只用临时虚拟表探测，不触碰任何业务数据。
 */
export function assertSqliteCapabilities(db) {
  const row = db.prepare('SELECT sqlite_version() AS v').get();
  const version = String(row?.v ?? '');
  const [major, minor] = version.split('.').map(Number);
  if (
    !Number.isFinite(major)
    || !Number.isFinite(minor)
    || major < 3
    || (major === 3 && minor < 43)
  ) {
    throw new Error(
      `SQLite ${version} 版本过低：需要 >= 3.43（FTS5 contentless_delete 才能真删索引）`
    );
  }
  try {
    db.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS temp.__umem_cap_probe USING fts5(x, content='', contentless_delete=1)"
    );
    db.exec('DROP TABLE IF EXISTS temp.__umem_cap_probe');
  } catch (err) {
    throw new Error(`SQLite 缺少 FTS5 contentless_delete 支持：${err?.message ?? err}`);
  }
}
