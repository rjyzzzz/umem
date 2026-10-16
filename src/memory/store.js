/**
 * store.js
 * SQLite 读写层（印象记忆库）。
 * 使用 node:sqlite 的 DatabaseSync，零第三方依赖。
 * 关键决策：
 *   - 中文检索靠 JS 侧 bigram 分词后写入普通 FTS5 列（tokenize.js），
 *     避开 FTS5 trigram 对 1~2 字中文静默失效的问题。
 *   - evidence 在写入前必须校验为 rawText 的逐字子串，防止伪造出处。
 *   - 参与者撤回时真删除其印象与 FTS 索引，落实可撤回权。
 */

import { DatabaseSync } from 'node:sqlite';
import { tokenize } from './tokenize.js';

// 受控词表（与接口契约 §2 保持一致）
const DIMENSIONS = Object.freeze([
  'personality', 'ability', 'social', 'emotion',
  'values', 'habit', 'relation', 'appearance',
]);
const POLARITIES = Object.freeze(['positive', 'negative', 'neutral', 'mixed']);
const SPONTANEITY = Object.freeze(['spontaneous', 'elicited', 'unknown']);
const CONTEXTS = Object.freeze(['private_chat', 'group', 'user_reported']);

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS impression (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  source_peer   TEXT NOT NULL,
  target        TEXT NOT NULL DEFAULT 'self',
  statement     TEXT NOT NULL,
  dimension     TEXT NOT NULL,
  polarity      TEXT NOT NULL,
  evidence      TEXT NOT NULL,
  evidence_ref  TEXT,
  context       TEXT NOT NULL,
  spontaneity   TEXT NOT NULL,
  said_at       INTEGER,
  confidence    REAL NOT NULL DEFAULT 1.0,
  salience      REAL NOT NULL DEFAULT 0.5,
  created_at    INTEGER NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active',
  CHECK (dimension IN ('personality','ability','social','emotion','values','habit','relation','appearance')),
  CHECK (polarity IN ('positive','negative','neutral','mixed')),
  CHECK (spontaneity IN ('spontaneous','elicited','unknown')),
  CHECK (status IN ('active','archived','deleted'))
);

-- ★ contentless_delete=1 是必须的：
--   默认的 contentless 表（content=''）**不支持 DELETE**，
--   实测报错 "cannot DELETE from contentless fts5 table"，
--   会让「参与者撤回」无法真正删数据，破坏伦理要求的可撤回权。
--   contentless_delete 需要 SQLite >= 3.43；本机为 3.53.4。
CREATE VIRTUAL TABLE IF NOT EXISTS impression_fts USING fts5(
  statement_tokens,
  evidence_tokens,
  content='',
  contentless_delete=1,
  tokenize='unicode61'
);

CREATE TABLE IF NOT EXISTS participant (
  peer_id       TEXT PRIMARY KEY,
  display       TEXT,
  consented_at  INTEGER,
  consent_note  TEXT,
  can_withdraw  INTEGER NOT NULL DEFAULT 1,
  withdrawn_at  INTEGER,
  msg_count     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS persona_snapshot (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  generated_at  INTEGER NOT NULL,
  peer_count    INTEGER,
  impression_count INTEGER,
  report_path   TEXT,
  payload       TEXT
);
`;

function mapRow(row) {
  return {
    id: Number(row.id),
    sourcePeer: row.source_peer,
    target: row.target,
    statement: row.statement,
    dimension: row.dimension,
    polarity: row.polarity,
    evidence: row.evidence,
    evidenceRef: row.evidence_ref,
    context: row.context,
    spontaneity: row.spontaneity,
    saidAt: row.said_at,
    confidence: row.confidence,
    salience: row.salience,
    createdAt: row.created_at,
    status: row.status,
  };
}

function assertEnum(value, name, allowed) {
  if (!allowed.includes(value)) {
    throw new Error(
      `${name} must be one of [${allowed.join(', ')}], got "${value}"`
    );
  }
}

export class Store {
  constructor({ dbPath = ':memory:', now = () => Date.now() } = {}) {
    this._now = now;
    this.db = new DatabaseSync(dbPath);
    this.db.exec(SCHEMA_SQL);
  }

  close() {
    this.db.close();
  }

  // ── 写入：参与者 ──

  addParticipant({ peerId, display, consentNote }) {
    if (!peerId || typeof peerId !== 'string') {
      throw new Error('peerId is required');
    }
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO participant
        (peer_id, display, consented_at, consent_note, can_withdraw, withdrawn_at, msg_count)
      VALUES
        (?, ?, ?, ?, 1, NULL,
          COALESCE((SELECT msg_count FROM participant WHERE peer_id = ?), 0))
    `);
    stmt.run(peerId, display ?? null, this._now(), consentNote ?? null, peerId);
  }

  // ── 写入：印象 ──

  addImpression(input, rawText) {
    this._validateImpressionInput(input, rawText);

    const p = this.db
      .prepare('SELECT peer_id, withdrawn_at FROM participant WHERE peer_id = ?')
      .get(input.sourcePeer);
    if (!p) {
      throw new Error(`Source peer "${input.sourcePeer}" is not registered`);
    }
    if (p.withdrawn_at != null) {
      throw new Error(`Source peer "${input.sourcePeer}" has withdrawn`);
    }

    const createdAt = this._now();
    const target = input.target ?? 'self';
    const spontaneity = input.spontaneity ?? 'unknown';
    const evidenceRef = input.evidenceRef ?? null;
    const saidAt = input.saidAt ?? null;
    const confidence = input.confidence ?? 1.0;
    const salience = input.salience ?? 0.5;

    const insertImpression = this.db.prepare(`
      INSERT INTO impression
        (source_peer, target, statement, dimension, polarity,
         evidence, evidence_ref, context, spontaneity, said_at,
         confidence, salience, created_at, status)
      VALUES
        (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
    `);
    const insertFts = this.db.prepare(`
      INSERT INTO impression_fts (rowid, statement_tokens, evidence_tokens)
      VALUES (?, ?, ?)
    `);

    this.db.prepare('BEGIN IMMEDIATE').run();
    try {
      const run = insertImpression.run(
        input.sourcePeer,
        target,
        input.statement,
        input.dimension,
        input.polarity,
        input.evidence,
        evidenceRef,
        input.context,
        spontaneity,
        saidAt,
        confidence,
        salience,
        createdAt
      );
      const id = Number(run.lastInsertRowid);
      insertFts.run(id, tokenize(input.statement), tokenize(input.evidence));
      this.db.prepare('COMMIT').run();
      return { id };
    } catch (err) {
      try {
        this.db.prepare('ROLLBACK').run();
      } catch {}
      throw err;
    }
  }

  _validateImpressionInput(input, rawText) {
    if (!input || typeof input !== 'object') {
      throw new Error('Impression input is required');
    }
    if (!input.sourcePeer || typeof input.sourcePeer !== 'string') {
      throw new Error('sourcePeer is required');
    }
    if (!input.statement || typeof input.statement !== 'string') {
      throw new Error('statement is required');
    }
    if (!input.evidence || typeof input.evidence !== 'string') {
      throw new Error('evidence is required');
    }
    assertEnum(input.dimension, 'dimension', DIMENSIONS);
    assertEnum(input.polarity, 'polarity', POLARITIES);
    assertEnum(input.context, 'context', CONTEXTS);
    if (input.spontaneity != null) {
      assertEnum(input.spontaneity, 'spontaneity', SPONTANEITY);
    }
    if (typeof rawText !== 'string') {
      throw new Error('rawText must be a string');
    }
    if (!rawText.includes(input.evidence)) {
      throw new Error(
        `Evidence must be a verbatim substring of rawText: "${input.evidence}"`
      );
    }
  }

  // ── 撤回：真删除 ──

  withdrawParticipant(peerId) {
    if (!peerId || typeof peerId !== 'string') {
      throw new Error('peerId is required');
    }

    const participant = this.db
      .prepare('SELECT peer_id, can_withdraw, withdrawn_at FROM participant WHERE peer_id = ?')
      .get(peerId);
    if (!participant) {
      throw new Error(`Participant "${peerId}" not found`);
    }
    if (participant.withdrawn_at != null) {
      return { removed: 0 };
    }
    if (participant.can_withdraw !== 1) {
      throw new Error(`Participant "${peerId}" cannot withdraw`);
    }

    const ids = this.db
      .prepare("SELECT id FROM impression WHERE source_peer = ? AND status = 'active'")
      .all(peerId)
      .map((r) => r.id);

    const delFts = this.db.prepare('DELETE FROM impression_fts WHERE rowid = ?');
    const delImp = this.db.prepare('DELETE FROM impression WHERE source_peer = ?');
    const markWithdrawn = this.db.prepare(
      'UPDATE participant SET withdrawn_at = ? WHERE peer_id = ?'
    );

    this.db.prepare('BEGIN IMMEDIATE').run();
    try {
      for (const id of ids) {
        delFts.run(id);
      }
      const run = delImp.run(peerId);
      markWithdrawn.run(this._now(), peerId);
      this.db.prepare('COMMIT').run();
      return { removed: run.changes };
    } catch (err) {
      try {
        this.db.prepare('ROLLBACK').run();
      } catch {}
      throw err;
    }
  }

  // ── 读取：检索 ──

  search(query, { limit = 10, dimension, polarity } = {}) {
    const tokens = tokenize(query);
    if (!tokens) {
      return [];
    }
    if (dimension != null) {
      assertEnum(dimension, 'dimension', DIMENSIONS);
    }
    if (polarity != null) {
      assertEnum(polarity, 'polarity', POLARITIES);
    }

    const conditions = ["impression_fts MATCH ?", "i.status = 'active'"];
    const params = [tokens];

    if (dimension) {
      conditions.push('i.dimension = ?');
      params.push(dimension);
    }
    if (polarity) {
      conditions.push('i.polarity = ?');
      params.push(polarity);
    }

    const sql = `
      SELECT i.*, bm25(impression_fts) AS rank
      FROM impression_fts
      JOIN impression i ON impression_fts.rowid = i.id
      WHERE ${conditions.join(' AND ')}
      ORDER BY rank ASC
      LIMIT ?
    `;
    params.push(Math.max(1, Number(limit) || 10));

    const stmt = this.db.prepare(sql);
    return stmt.all(...params).map(mapRow);
  }

  byPeer(peerId, { limit } = {}) {
    let sql = `
      SELECT * FROM impression
      WHERE source_peer = ? AND status = 'active'
      ORDER BY created_at DESC
    `;
    const params = [peerId];
    if (limit != null && Number.isFinite(Number(limit))) {
      sql += ' LIMIT ?';
      params.push(Number(limit));
    }
    const stmt = this.db.prepare(sql);
    return stmt.all(...params).map(mapRow);
  }

  // ── 统计 ──

  stats() {
    const total = Number(
      this.db.prepare('SELECT COUNT(*) AS c FROM impression').get().c
    );
    const active = Number(
      this.db
        .prepare("SELECT COUNT(*) AS c FROM impression WHERE status = 'active'")
        .get().c
    );
    const peers = Number(
      this.db
        .prepare('SELECT COUNT(*) AS c FROM participant WHERE withdrawn_at IS NULL')
        .get().c
    );

    const groupBy = (column, table = 'impression') => {
      const rows = this.db
        .prepare(
          `SELECT ${column} AS key, COUNT(*) AS c
           FROM ${table}
           WHERE status = 'active'
           GROUP BY ${column}`
        )
        .all();
      const obj = {};
      for (const row of rows) {
        obj[row.key] = Number(row.c);
      }
      return obj;
    };

    return {
      total,
      active,
      peers,
      byDimension: groupBy('dimension'),
      byPolarity: groupBy('polarity'),
      byContext: groupBy('context'),
    };
  }

  // ── 快照 ──

  snapshot(persona, reportPath) {
    if (!persona || typeof persona !== 'object') {
      throw new Error('persona is required');
    }
    const generatedAt = persona.generatedAt ?? this._now();
    const peerCount = persona.peerCount ?? null;
    const impressionCount = persona.impressionCount ?? null;
    const stmt = this.db.prepare(`
      INSERT INTO persona_snapshot
        (generated_at, peer_count, impression_count, report_path, payload)
      VALUES (?, ?, ?, ?, ?)
    `);
    const run = stmt.run(
      generatedAt,
      peerCount,
      impressionCount,
      reportPath ?? null,
      JSON.stringify(persona)
    );
    return { id: Number(run.lastInsertRowid) };
  }
}
