// shared/egress/sqliteAudit —— 可验证的 llm_egress 持久审计（临时 SQLite 库）。
//
// 为什么需要它（计划书 §24.6 / §27.4）：
// - JSONL / 回调只能证明「调用方想记一条」，不能证明「记录真的落盘」；
// - 本模块用独立 SQLite 文件（不是 umem 主库，因此不改变 canonical schema）：
//   * 发送前先 INSERT 一行 outcome='attempt'，写失败 → 调用方必须阻止外发；
//   * 发送结束（成功/失败/将重试）再 UPDATE 同一行的 outcome/error_*；
//   * 只存 policyId / policyHash / inputSha256 / attempt / endpointHost 与错误摘要，
//     不存 prompt、system、响应正文或任何聊天内容。
//
// 边界：本文件是 shared 叶子层，只允许 Node 内置模块。
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

/** 列清单是合同的一部分：测试会断言这里不存在正文列。 */
export const LLM_EGRESS_COLUMNS = Object.freeze([
  'id',
  'started_at',
  'finished_at',
  'policy_id',
  'policy_hash',
  'endpoint_host',
  'input_sha256',
  'attempt',
  'outcome',
  'error_code',
  'error_summary',
]);

const OUTCOMES = Object.freeze(['attempt', 'success', 'failure', 'retry', 'blocked']);

const CREATE_SQL = `
CREATE TABLE IF NOT EXISTS llm_egress (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at    INTEGER NOT NULL,
  finished_at   INTEGER,
  policy_id     TEXT    NOT NULL,
  policy_hash   TEXT    NOT NULL,
  endpoint_host TEXT,
  input_sha256  TEXT    NOT NULL,
  attempt       INTEGER NOT NULL CHECK (attempt >= 0),
  outcome       TEXT    NOT NULL DEFAULT 'attempt'
                        CHECK (outcome IN ('attempt','success','failure','retry','blocked')),
  error_code    TEXT,
  error_summary TEXT,
  CHECK (length(input_sha256) = 64),
  CHECK (length(policy_hash) = 64)
);
CREATE INDEX IF NOT EXISTS idx_llm_egress_input ON llm_egress(input_sha256, attempt);
CREATE INDEX IF NOT EXISTS idx_llm_egress_policy ON llm_egress(policy_id, started_at);
`;

function normalizeSummary(value) {
  if (value === null || value === undefined) return null;
  // 只允许单行、有限长度；即便调用方误传正文，也不会整段落盘。
  const text = String(value)
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  return text || null;
}

function assertRecord(record) {
  if (!record || typeof record !== 'object') throw new Error('llm_egress record is required');
  if (typeof record.policyId !== 'string' || !record.policyId) throw new Error('llm_egress policyId is required');
  if (typeof record.policyHash !== 'string' || !/^[0-9a-f]{64}$/.test(record.policyHash)) {
    throw new Error('llm_egress policyHash must be 64-char sha256 hex');
  }
  if (typeof record.inputSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.inputSha256)) {
    throw new Error('llm_egress inputSha256 must be 64-char sha256 hex');
  }
  if (!Number.isInteger(record.attempt) || record.attempt < 0) {
    throw new Error('llm_egress attempt must be a non-negative integer');
  }
}

function mapRow(row) {
  return {
    id: Number(row.id),
    startedAt: Number(row.started_at),
    finishedAt: row.finished_at == null ? null : Number(row.finished_at),
    policyId: row.policy_id,
    policyHash: row.policy_hash,
    endpointHost: row.endpoint_host ?? null,
    inputSha256: row.input_sha256,
    attempt: Number(row.attempt),
    outcome: row.outcome,
    errorCode: row.error_code ?? null,
    errorSummary: row.error_summary ?? null,
  };
}

/**
 * 打开（或创建）一个独立的 llm_egress 审计库。
 *
 * @param {string} dbPath 必须是显式路径；生产可用环境变量 `UMEM_LLM_EGRESS_DB`
 * @param {{now?:()=>number}} [opts]
 * @returns {{
 *   dbPath:string,
 *   beginAttempt:(record:object)=>{id:number},
 *   finishAttempt:(handle:{id:number}|null,result:{outcome:string,errorCode?:string,errorSummary?:string})=>void,
 *   list:(limit?:number)=>object[],
 *   columns:()=>string[],
 *   close:()=>void,
 * }}
 */
export function createSqliteEgressAudit(dbPath, { now = () => Date.now() } = {}) {
  if (typeof dbPath !== 'string' || dbPath.trim() === '') {
    throw new Error('createSqliteEgressAudit 需要显式 dbPath');
  }
  const resolved = path.resolve(dbPath);
  const dir = path.dirname(resolved);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const db = new DatabaseSync(resolved);
  // 默认 rollback journal：单行 INSERT 提交后立即可从主文件读到，
  // 不像 WAL 那样需要额外 checkpoint 才能被外部校验工具看到。
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(CREATE_SQL);

  const insert = db.prepare(
    `INSERT INTO llm_egress
       (started_at, policy_id, policy_hash, endpoint_host, input_sha256, attempt, outcome)
     VALUES (?, ?, ?, ?, ?, ?, 'attempt')`
  );
  const update = db.prepare(
    `UPDATE llm_egress
        SET finished_at = ?, outcome = ?, error_code = ?, error_summary = ?
      WHERE id = ?`
  );

  return {
    dbPath: resolved,
    // 供 createOpenCodeLlm() 判定“可验证的持久审计”：SQLite 写入成功即落盘，
    // 且有 list()/columns() 可核验；JSONL/回调没有这个标记。
    kind: 'sqlite',
    persistent: true,
    beginAttempt(record) {
      assertRecord(record);
      const info = insert.run(
        now(),
        record.policyId,
        record.policyHash,
        record.endpointHost ?? null,
        record.inputSha256,
        record.attempt
      );
      return { id: Number(info.lastInsertRowid) };
    },
    finishAttempt(handle, result = {}) {
      if (!handle || !Number.isInteger(Number(handle.id))) return;
      const outcome = OUTCOMES.includes(result.outcome) ? result.outcome : 'failure';
      const info = update.run(
        now(),
        outcome,
        result.errorCode ? String(result.errorCode).slice(0, 80) : null,
        normalizeSummary(result.errorSummary),
        Number(handle.id)
      );
      if (Number(info.changes) !== 1) {
        throw new Error(`llm_egress 结果更新失败：row ${handle.id} 不存在`);
      }
    },
    list(limit = 100) {
      const cap = Math.max(1, Math.min(1000, Number(limit) || 100));
      return db
        .prepare('SELECT * FROM llm_egress ORDER BY id ASC LIMIT ?')
        .all(cap)
        .map(mapRow);
    },
    columns() {
      return db.prepare('PRAGMA table_info(llm_egress)').all().map((column) => column.name);
    },
    close() {
      try { db.close(); } catch { /* already closed */ }
    },
  };
}
