/**
 * retrieve.js
 * 印象库检索层：基于 SQLite FTS5 + JS 侧 bigram 分词实现关键词搜索与统计。
 * 所有读取函数接收 DatabaseSync 实例作为第一个参数，保持与 store/index 的解耦。
 */

import { tokenize } from './tokenize.js';

/**
 * 将 SQLite 行对象转换为接口约定的驼峰式印象对象。
 * @param {object} row
 * @returns {object}
 */
function rowToImpression(row) {
  return {
    id: row.id,
    sourcePeer: row.source_peer,
    target: row.target ?? 'self',
    statement: row.statement,
    dimension: row.dimension,
    polarity: row.polarity,
    evidence: row.evidence,
    evidenceRef: row.evidence_ref ?? null,
    context: row.context,
    spontaneity: row.spontaneity,
    saidAt: row.said_at ?? null,
    confidence: row.confidence,
    salience: row.salience,
    createdAt: row.created_at,
    status: row.status,
  };
}

/**
 * 关键词检索（FTS5 bigram + bm25 排序）。
 * @param {DatabaseSync} db
 * @param {string} query
 * @param {object} [options]
 * @param {number} [options.limit=10]
 * @param {string} [options.dimension]
 * @param {string} [options.polarity]
 * @param {string} [options.status='active']
 * @returns {object[]}
 */
export function search(db, query, { limit = 10, dimension, polarity, status = 'active' } = {}) {
  const qTokens = tokenize(query).trim();
  const params = [];
  let sql;

  if (qTokens) {
    // 先 FTS5 召回并排序，再与 impression 表 join 做业务过滤。
    // 内层 LIMIT 放大，避免业务过滤后结果不足。
    const innerLimit = Math.max(limit * 10, 200);
    sql = `
      SELECT i.*
      FROM (
        SELECT rowid, bm25(impression_fts) AS score
        FROM impression_fts
        WHERE impression_fts MATCH ?
        ORDER BY score
        LIMIT ?
      ) AS s
      JOIN impression AS i ON i.id = s.rowid
      WHERE i.status = ?
    `;
    params.push(qTokens, innerLimit, status);

    if (dimension) {
      sql += ' AND i.dimension = ?';
      params.push(dimension);
    }
    if (polarity) {
      sql += ' AND i.polarity = ?';
      params.push(polarity);
    }

    sql += ' ORDER BY s.score, i.created_at DESC LIMIT ?';
    params.push(limit);
  } else {
    sql = `SELECT * FROM impression WHERE status = ?`;
    params.push(status);

    if (dimension) {
      sql += ' AND dimension = ?';
      params.push(dimension);
    }
    if (polarity) {
      sql += ' AND polarity = ?';
      params.push(polarity);
    }

    sql += ' ORDER BY created_at DESC LIMIT ?';
    params.push(limit);
  }

  const rows = db.prepare(sql).all(...params);
  return rows.map(rowToImpression);
}

/**
 * 按来源列出印象。
 * @param {DatabaseSync} db
 * @param {string} peerId
 * @param {object} [options]
 * @param {number} [options.limit]
 * @returns {object[]}
 */
export function byPeer(db, peerId, { limit } = {}) {
  let sql = `SELECT * FROM impression WHERE source_peer = ? AND status = 'active' ORDER BY created_at DESC`;
  const params = [peerId];

  if (typeof limit === 'number' && Number.isFinite(limit)) {
    sql += ' LIMIT ?';
    params.push(limit);
  }

  const rows = db.prepare(sql).all(...params);
  return rows.map(rowToImpression);
}

/**
 * 统计数字。
 * @param {DatabaseSync} db
 * @returns {object}
 */
export function stats(db) {
  const totalStmt = db.prepare('SELECT COUNT(*) AS c FROM impression');
  const activeStmt = db.prepare(`SELECT COUNT(*) AS c FROM impression WHERE status = 'active'`);
  const peerStmt = db.prepare('SELECT COUNT(*) AS c FROM participant');

  const dimStmt = db.prepare(`
    SELECT dimension, COUNT(*) AS c
    FROM impression
    WHERE status = 'active'
    GROUP BY dimension
  `);
  const polStmt = db.prepare(`
    SELECT polarity, COUNT(*) AS c
    FROM impression
    WHERE status = 'active'
    GROUP BY polarity
  `);
  const ctxStmt = db.prepare(`
    SELECT context, COUNT(*) AS c
    FROM impression
    WHERE status = 'active'
    GROUP BY context
  `);

  const total = Number(totalStmt.get().c);
  const active = Number(activeStmt.get().c);
  const peers = Number(peerStmt.get().c);

  const toRecord = (rows) => Object.fromEntries(rows.map((r) => [r.dimension ?? r.polarity ?? r.context, Number(r.c)]));

  return {
    total,
    active,
    peers,
    byDimension: toRecord(dimStmt.all()),
    byPolarity: toRecord(polStmt.all()),
    byContext: toRecord(ctxStmt.all()),
  };
}
