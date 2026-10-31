// umem/domain/memoryKey —— 去重键的唯一表达（计划书 INV-2 / T1-1）。
//
// 应用层查询与唯一索引必须使用完全一致的谓词：`(kind, subject, text)` 且
// `status <> 'deleted'`。这里把键与谓词集中到一处，避免两边各写一份。
export const DEDUPE_PREDICATE = "status <> 'deleted'";

export function memoryKey(kind, subject, text) {
  return `${String(kind)}\u0000${String(subject)}\u0000${String(text)}`;
}

export function dedupeSql({ table = 'memory', alias = '' } = {}) {
  const prefix = alias ? `${alias}.` : '';
  return `${prefix}kind = ? AND ${prefix}subject = ? AND ${prefix}text = ? AND ${prefix}status <> 'deleted'`;
}

export function uniqueIndexSql() {
  return `CREATE UNIQUE INDEX IF NOT EXISTS uq_memory_kind_subject_text
    ON memory(kind, subject, text) WHERE status <> 'deleted'`;
}
