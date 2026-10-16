/**
 * index.js
 * 印象记忆库门面（ImpressionStore）。
 * 组合 SQLite 读写层、检索层、聚类与报告渲染，提供唯一对外入口。
 * 关键决策：
 *   - 写入由 store.js 负责，确保 evidence 校验与参与者知情同意。
 *   - 聚类与报告使用 cluster.js / report.js，按独立来源人数加权。
 *   - 所有时间通过构造时注入的 now() 获取，便于测试。
 */

import { Store } from './store.js';
import { buildPersona } from './cluster.js';
import { renderReport as renderReportImpl } from './report.js';
import {
  DIMENSIONS,
  POLARITIES,
  SPONTANEITY,
  CONTEXTS,
  STATUS,
} from './constants.js';

function mapRow(row) {
  return {
    id: Number(row.id),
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

export class ImpressionStore {
  constructor({ dbPath = ':memory:', now = () => Date.now() } = {}) {
    this._now = now;
    this._store = new Store({ dbPath, now });
  }

  addParticipant(input) {
    return this._store.addParticipant(input);
  }

  addImpression(input, rawText) {
    return this._store.addImpression(input, rawText);
  }

  withdrawParticipant(peerId) {
    return this._store.withdrawParticipant(peerId);
  }

  search(query, options = {}) {
    return this._store.search(query, options);
  }

  byPeer(peerId, options = {}) {
    return this._store.byPeer(peerId, options);
  }

  stats() {
    return this._store.stats();
  }

  buildPersona({ minPeers = 1 } = {}) {
    const rows = this._store.db
      .prepare("SELECT * FROM impression WHERE status = 'active'")
      .all();
    const impressions = rows.map(mapRow);
    return buildPersona(impressions, { minPeers, now: this._now });
  }

  renderReport(persona) {
    return renderReportImpl(persona);
  }

  snapshot(persona, reportPath) {
    return this._store.snapshot(persona, reportPath);
  }

  close() {
    this._store.close();
  }
}

export { DIMENSIONS, POLARITIES, SPONTANEITY, CONTEXTS, STATUS };
