// umem/storage/tx —— 唯一可重入事务原语（计划书 INV-1 / §9.1）。
//
// node:sqlite 不支持嵌套 BEGIN（会报 "cannot start a transaction within a transaction"）。
// Store / service 需要把「多次写 + 审计」包成一个原子操作，所以用深度计数：
// 外层 BEGIN，内层直接加入；任何一层抛错都回滚整个外层事务。
export function runInTransaction(db, state, fn) {
  if (state.depth > 0) return fn();

  db.exec('BEGIN');
  state.depth = 1;
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* 回滚失败也不要盖住原始错误 */ }
    throw error;
  } finally {
    state.depth = 0;
  }
}
