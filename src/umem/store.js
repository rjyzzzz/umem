import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { tokenize } from '../memory/tokenize.js';
import { defaultSensitivity } from './constants.js';
import { normalizeEntryRow, indexTextForEntry, buildFtsQuery } from './worldbook.js';

function toTimestamp(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return Math.floor(value);
  if (typeof value === 'string') return Math.floor(Date.parse(value));
  return null;
}

function placeholders(n) {
  return Array.from({ length: n }, () => '?').join(', ');
}

export class Store {
  constructor({ dbPath, now }) {
    this.db = new DatabaseSync(dbPath);
    this.now = now ?? (() => Date.now());
  }

  init() {
    const schemaUrl = new URL('./schema.sql', import.meta.url);
    const sql = readFileSync(schemaUrl, 'utf8');
    this.db.exec(sql);
    return this;
  }

  close() {
    this.db.close();
  }

  _ts() {
    return toTimestamp(this.now());
  }

  upsertPerson({ personId, display, role, accessLevel }) {
    const ts = this._ts();
    const stmt = this.db.prepare(`
      INSERT INTO person (person_id, display, role, access_level, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(person_id) DO UPDATE SET
        display = excluded.display,
        role = excluded.role,
        access_level = excluded.access_level,
        updated_at = excluded.updated_at
    `);
    stmt.run(
      personId,
      display ?? null,
      role ?? 'stranger',
      accessLevel ?? 0,
      ts,
      ts
    );
    return this.getPerson(personId);
  }

  getPerson(personId) {
    const stmt = this.db.prepare('SELECT * FROM person WHERE person_id = ?');
    const row = stmt.get(personId);
    return row ?? null;
  }

  grant(personId, accessLevel, note) {
    const ts = this._ts();
    const existed = this.getPerson(personId);

    // ★ 这里原来是裸 UPDATE：查不到这个人时命中 0 行、【静默成功】，
    //   调用方拿到 null 却以为授权生效了 —— 实测踩到（授权了 QQ 号，权限还是 0 级）。
    //   改成显式 upsert，缺人就建档。
    if (!existed) {
      const ins = this.db.prepare(
        'INSERT INTO person (person_id, display, role, access_level, note, created_at, updated_at) VALUES (?, NULL, ?, ?, ?, ?, ?)'
      );
      ins.run(personId, 'stranger', accessLevel, note ?? null, ts, ts);
      this.audit({ actor: 'system', action: 'person', target: personId, detail: { auto: true, by: 'grant' } });
    } else {
      const stmt = this.db.prepare(
        'UPDATE person SET access_level = ?, note = COALESCE(?, note), updated_at = ? WHERE person_id = ?'
      );
      stmt.run(accessLevel, note ?? null, ts, personId);
    }

    if (note) {
      this.audit({ actor: 'system', action: 'grant', target: personId, detail: note });
    }
    return this.getPerson(personId);
  }

  listPersons() {
    const stmt = this.db.prepare('SELECT * FROM person ORDER BY created_at');
    const rows = stmt.all();
    return rows;
  }

  remember({
    kind,
    subject,
    author,
    text,
    sensitivity,
    originKey,
    originKind,
    evidence,
    evidenceRef,
    extra,
    expiresAt,
  }) {
    const ts = this._ts();
    const s =
      typeof sensitivity === 'number'
        ? sensitivity
        : (defaultSensitivity(originKind) ?? 0);

    const extraJson = extra != null ? JSON.stringify(extra) : null;
    const evidenceJson =
      evidence != null
        ? typeof evidence === 'string'
          ? evidence
          : JSON.stringify(evidence)
        : null;

    // ★ 语义去重（upsert）：同 (kind, subject, text) 视为【同一条记忆】，无论来自哪个会话。
    //
    //   为什么必须有：唯一索引是 `(origin_key, kind, text)`，而「同一条记忆从不同会话
    //   写进来」时 origin_key 不同 —— 索引根本拦不住。实测一条印象因此堆成了 4 份
    //   （分别来自 private:2673385107 / private:2598382204 / group:580750290 / group:838486105）。
    //
    //   命中已有条目时：取【最高】敏感度（绝不降级，否则私聊内容会被降级成群里可见），
    //   并刷新来源与时间，而不是新插一行。
    const kindValue = kind ?? 'note';
    const subjectValue = subject ?? 'self';

    // ★ 默认过期（安全网）：thought/topic 这类"待办"如果调用方没给过期时间，就按 kind 给一个。
    //   为什么必须有：实测 main 的库里躺着一条 181 小时前的「欠wsr一个笑话…下次唤醒先把这个补上」，
    //   以及 8 条每日【群外状态】——全都 status=active、expires_at=NULL，于是【每轮唤醒都被注入】，
    //   AI 每次都以为还没做，反复去补。显式传了 expiresAt 就尊重调用方。
    const DEFAULT_TTL_MS = { thought: 48 * 60 * 60 * 1000, topic: 14 * 24 * 60 * 60 * 1000 };
    const ttlDefault = DEFAULT_TTL_MS[kindValue] ?? null;

    // ★ 同标签话题「顶替」：形如「【群外状态】…」的每日状态更新会一天堆一条（实测堆了 8 条，
    //   内容只是日期不同）。同一作者、同一开头标签【X】的旧话题，在新的一条写入时归档。
    //   ★ 必须排除 text 完全相同的那条 —— 否则"重复写同一条"会先被归档、再被 upsert 命中，
    //     结果留在 archived 状态里看不见了。
    const tag = (String(text ?? '').match(/^【([^】]{1,12})】/) || [])[1];
    if (kindValue === 'topic' && tag) {
      this.db
        .prepare(
          `UPDATE memory SET status = 'archived', updated_at = ?
            WHERE kind = 'topic' AND author = ? AND status = 'active' AND text LIKE ? AND text != ?`
        )
        .run(ts, author, `【${tag}】%`, String(text ?? ''));
    }

    const existing = this.db
      .prepare(
        'SELECT * FROM memory WHERE kind = ? AND subject = ? AND text = ? AND status != ? LIMIT 1'
      )
      .get(kindValue, subjectValue, text, 'deleted');

    if (existing) {
      this.db
        .prepare(
          `UPDATE memory
              SET sensitivity = ?,
                  origin_key  = COALESCE(?, origin_key),
                  origin_kind = COALESCE(?, origin_kind),
                  updated_at  = ?,
                  last_used_at = ?
            WHERE id = ?`
        )
        .run(
          Math.max(Number(existing.sensitivity) || 0, s),
          originKey ?? null,
          originKind ?? null,
          ts,
          ts,
          existing.id
        );
      return this.getMemory(existing.id);
    }

    const stmt = this.db.prepare(`
      INSERT INTO memory (
        kind, subject, author, text, sensitivity,
        origin_key, origin_kind, evidence, evidence_ref, extra,
        status, created_at, updated_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      kind ?? 'note',
      subject ?? 'self',
      author ?? 'system',
      text ?? '',
      s,
      originKey ?? null,
      originKind ?? null,
      evidenceJson,
      evidenceRef ?? null,
      extraJson,
      'active',
      ts,
      ts,
      // 显式给的过期时间优先；没给就按 kind 的默认 TTL（见上面的 DEFAULT_TTL_MS 注释）
      expiresAt != null ? toTimestamp(expiresAt) : (ttlDefault ? ts + ttlDefault : null)
    );

    const idRow = this.db.prepare('SELECT last_insert_rowid() AS id').get();
    const id = idRow.id;

    const tokens = tokenize(text ?? '');
    const ftsStmt = this.db.prepare(
      'INSERT INTO memory_fts(rowid, text_tokens) VALUES (?, ?)'
    );
    ftsStmt.run(id, tokens);

    this.audit({
      actor: author ?? 'system',
      action: 'remember',
      target: String(id),
      detail: kind,
    });

    return this.getMemory(id);
  }

  getMemory(id) {
    const stmt = this.db.prepare('SELECT * FROM memory WHERE id = ?');
    const row = stmt.get(id);
    return row ?? null;
  }

  updateMemory(id, patch) {
    const columnMap = {
      kind: 'kind',
      subject: 'subject',
      author: 'author',
      text: 'text',
      sensitivity: 'sensitivity',
      originKey: 'origin_key',
      originKind: 'origin_kind',
      evidence: 'evidence',
      evidenceRef: 'evidence_ref',
      extra: 'extra',
      status: 'status',
      expiresAt: 'expires_at',
    };

    const entries = Object.entries(patch).filter(([key]) => columnMap[key]);
    if (entries.length === 0) {
      return this.getMemory(id);
    }

    // ★ 先确认这条记忆存在。否则下面的 UPDATE 命中 0 行，但 FTS 重建照做 ——
    //   会在 memory_fts 里凭空多出一条指向不存在行的【孤儿索引】，污染检索结果。
    if (!this.getMemory(id)) return null;

    const ts = this._ts();
    const sets = [];
    const values = [];

    for (const [key, value] of entries) {
      sets.push(`${columnMap[key]} = ?`);
      if (key === 'evidence') {
        // ★ 必须与 remember() 一致：字符串【原样存】，非字符串才 JSON 化。
        //   原来一律 JSON.stringify，会把 evidence 'foo' 存成 '"foo"'（带引号），
        //   同一字段出现两种格式，下游解析就崩。
        values.push(value != null ? (typeof value === 'string' ? value : JSON.stringify(value)) : null);
      } else if (key === 'extra') {
        values.push(value != null ? JSON.stringify(value) : null);
      } else if (key === 'expiresAt') {
        values.push(value != null ? toTimestamp(value) : null);
      } else {
        values.push(value ?? null);
      }
    }

    // 更新主表 + 重建 FTS 必须原子：否则中途失败会留下「文本改了但索引还是旧的」
    this._tx(() => {
      const stmt = this.db.prepare(
        `UPDATE memory SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`
      );
      stmt.run(...values, ts, id);

      if (patch.text !== undefined) {
        const del = this.db.prepare('DELETE FROM memory_fts WHERE rowid = ?');
        del.run(id);

        const tokens = tokenize(patch.text ?? '');
        const ins = this.db.prepare(
          'INSERT INTO memory_fts(rowid, text_tokens) VALUES (?, ?)'
        );
        ins.run(id, tokens);
      }
    });

    return this.getMemory(id);
  }

  /**
   * 批量标记「被用过」。
   * 只动 last_used_at，**不动 updated_at** —— 否则每读一次就打乱一次按时间的排序，
   * 条目会跳位置（这正是之前"一会儿有一会儿没"的成因之一）。
   */
  touchUsed(ids, ts) {
    const list = (Array.isArray(ids) ? ids : [])
      .map((n) => Number(n))
      .filter((n) => Number.isFinite(n));
    if (list.length === 0) return 0;

    const stmt = this.db.prepare(
      `UPDATE memory SET last_used_at = ? WHERE id IN (${placeholders(list.length)})`
    );
    const info = stmt.run(ts ?? this._ts(), ...list);
    return info.changes;
  }

  /**
   * 事务包装。本模块多处是「多次写必须同时成功或同时失败」：
   * 例如 remember 要同时写 memory + memory_fts（+ audit），
   * 中途抛异常会留下「记忆写了但检索不到」的不一致。
   * node:sqlite 没有 better-sqlite3 的 transaction() 助手，用 BEGIN/COMMIT/ROLLBACK。
   */
  _tx(fn) {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* 回滚失败也不要盖住原始错误 */ }
      throw error;
    }
  }

  forget(id) {
    const ftsStmt = this.db.prepare('DELETE FROM memory_fts WHERE rowid = ?');
    ftsStmt.run(id);

    const stmt = this.db.prepare('DELETE FROM memory WHERE id = ?');
    const info = stmt.run(id);
    return info.changes > 0;
  }

  listMemories({ kinds, subject, status, limit = 100 } = {}) {
    const conditions = [];
    const values = [];

    if (kinds != null) {
      const arr = Array.isArray(kinds)
        ? kinds
        : String(kinds)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
      if (arr.length > 0) {
        conditions.push(`kind IN (${placeholders(arr.length)})`);
        values.push(...arr);
      }
    }

    if (subject != null) {
      conditions.push('subject = ?');
      values.push(subject);
    }

    if (status != null) {
      conditions.push('status = ?');
      values.push(status);
    } else {
      // 默认只看 active：supersede 会把被顶替的旧话题置为 archived，
      // 不过滤的话它们照样被召回、照样注入（那就白顶替了）。
      conditions.push(`status = 'active'`);
    }
    // 过期的一律不召回（purgeExpired 会真正删掉；这里先保证"不会注入"）
    conditions.push('(expires_at IS NULL OR expires_at > ?)');
    values.push(this._ts());

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const stmt = this.db.prepare(
      `SELECT * FROM memory ${where} ORDER BY updated_at DESC LIMIT ?`
    );
    const rows = stmt.all(...values, limit);
    return rows;
  }

  searchMemories({ query, kinds, subject, limit = 50 } = {}) {
    if (!query || String(query).trim() === '') {
      return this.listMemories({ kinds, subject, limit });
    }

    const tokens = tokenize(String(query));
    const conditions = ['memory_fts MATCH ?'];
    const values = [tokens];

    if (kinds != null) {
      const arr = Array.isArray(kinds)
        ? kinds
        : String(kinds)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
      if (arr.length > 0) {
        conditions.push(`m.kind IN (${placeholders(arr.length)})`);
        values.push(...arr);
      }
    }

    if (subject != null) {
      conditions.push('m.subject = ?');
      values.push(subject);
    }

    // 与 listMemories 同样的两道：只看 active、且不过期（否则过期/被顶替的条目照样召回注入）
    conditions.push(`m.status = 'active'`);
    conditions.push('(m.expires_at IS NULL OR m.expires_at > ?)');
    values.push(this._ts());

    const where = conditions.join(' AND ');
    const stmt = this.db.prepare(`
      SELECT m.* FROM memory_fts
      JOIN memory m ON m.id = memory_fts.rowid
      WHERE ${where}
      ORDER BY rank
      LIMIT ?
    `);
    const rows = stmt.all(...values, limit);
    return rows;
  }

  audit({ actor, action, target, detail }) {
    const ts = this._ts();
    const detailValue =
      detail != null
        ? typeof detail === 'string'
          ? detail
          : JSON.stringify(detail)
        : null;

    const stmt = this.db.prepare(`
      INSERT INTO audit (actor, action, target, detail, at)
      VALUES (?, ?, ?, ?, ?)
    `);
    stmt.run(actor ?? 'system', action ?? 'unknown', target ?? null, detailValue, ts);
    return this;
  }

  listAudit(limit = 100) {
    const stmt = this.db.prepare(
      'SELECT * FROM audit ORDER BY at DESC LIMIT ?'
    );
    const rows = stmt.all(limit);
    return rows;
  }

  stats() {
    const persons = this.db.prepare('SELECT COUNT(*) AS c FROM person').get().c;
    const memories = this.db.prepare('SELECT COUNT(*) AS c FROM memory').get().c;

    const byKind = {};
    const kindRows = this.db.prepare('SELECT kind, COUNT(*) AS c FROM memory GROUP BY kind').all();
    for (const row of kindRows) {
      byKind[row.kind] = row.c;
    }

    const bySensitivity = {};
    const sensRows = this.db.prepare(
      'SELECT sensitivity, COUNT(*) AS c FROM memory GROUP BY sensitivity'
    ).all();
    for (const row of sensRows) {
      bySensitivity[row.sensitivity] = row.c;
    }

    const byStatus = {};
    const statusRows = this.db.prepare(
      'SELECT status, COUNT(*) AS c FROM memory GROUP BY status'
    ).all();
    for (const row of statusRows) {
      byStatus[row.status] = row.c;
    }

    return { persons, memories, byKind, bySensitivity, byStatus };
  }

  purgeExpired() {
    const ts = this._ts();
    const select = this.db.prepare(
      'SELECT id FROM memory WHERE expires_at IS NOT NULL AND expires_at <= ?'
    );
    const ids = select.all(ts).map((row) => row.id);

    if (ids.length === 0) {
      return 0;
    }

    const ftsStmt = this.db.prepare(
      `DELETE FROM memory_fts WHERE rowid IN (${placeholders(ids.length)})`
    );
    ftsStmt.run(...ids);

    const delStmt = this.db.prepare(
      `DELETE FROM memory WHERE id IN (${placeholders(ids.length)})`
    );
    const info = delStmt.run(...ids);

    return info.changes;
  }

  // ── 好感度 ──────────────────────────────────────────────────────
  // 本层只负责「读写」，不做任何夹紧或权限判断 ——
  // 上限/额度/幅度的唯一实现在 affinity.js，身份判定在 service.js。

  getAffinity(originKey, personId) {
    const row = this.db
      .prepare('SELECT * FROM affinity WHERE origin_key = ? AND person_id = ?')
      .get(originKey, personId);
    return row ?? null;
  }

  /** 某会话下的全部好感度，带上 person 的 role/display（上限要靠 role 现算）。 */
  listAffinity(originKey) {
    const rows = this.db
      .prepare(
        `SELECT a.*, p.role AS role, p.display AS display, p.access_level AS access_level
           FROM affinity a
           LEFT JOIN person p ON p.person_id = a.person_id
          WHERE a.origin_key = ?
          ORDER BY a.value DESC, a.updated_at DESC`
      )
      .all(originKey);
    return rows;
  }

  /** 跨会话的全局视图：同一个人可能在多个会话里各有一份。 */
  listAffinityByPerson(personId) {
    return this.db
      .prepare(
        `SELECT a.*, p.role AS role, p.display AS display
           FROM affinity a
           LEFT JOIN person p ON p.person_id = a.person_id
          WHERE a.person_id = ?
          ORDER BY a.value DESC`
      )
      .all(personId);
  }

  /**
   * 过去 24 小时【AI】已用掉的额度（Σ|applied|）。
   *
   * 两个口径都必须对：
   * 1. 只算 applied 不算 proposed —— 被夹掉的部分没落地，不该占额度。
   * 2. 只算 source='ai' —— 管理员手动设定（absolute）与系统变更不占 AI 的额度。
   *    否则管理员随手把某人设到上限，那一下的差值就把 AI 当天的额度吃光，
   *    AI 之后 24 小时完全动不了（CLI 实测踩到：设 95 → 落地 +30 → 额度归零）。
   */
  affinitySpent24h(originKey, personId, since) {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(ABS(applied)), 0) AS spent
           FROM affinity_log
          WHERE origin_key = ? AND person_id = ? AND at >= ? AND source = 'ai'`
      )
      .get(originKey, personId, since);
    return Number(row?.spent ?? 0);
  }

  /**
   * 写入好感度并记账 —— 两件事必须同生同灭，
   * 否则会出现「值变了但没有流水」（事后无法解释值是怎么来的）或
   * 「有流水但值没变」（额度被白白扣掉）。
   */
  saveAffinity({ originKey, personId, value, log }) {
    const ts = this._ts();

    return this._tx(() => {
      this.db
        .prepare(
          `INSERT INTO affinity (origin_key, person_id, value, first_seen_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(origin_key, person_id) DO UPDATE SET
             value      = excluded.value,
             updated_at = excluded.updated_at`
        )
        .run(originKey, personId, value, ts, ts);

      if (log) {
        this.db
          .prepare(
            `INSERT INTO affinity_log
               (at, origin_key, person_id, before_v, after_v, proposed, applied, cap, capped_by, reason, actor, source)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            ts,
            originKey,
            personId,
            log.beforeV ?? 0,
            log.afterV ?? value,
            log.proposed ?? 0,
            log.applied ?? 0,
            log.cap ?? 0,
            log.cappedBy ?? null,
            log.reason ?? null,
            log.actor ?? 'system',
            log.source ?? 'ai'
          );
      }

      return this.getAffinity(originKey, personId);
    });
  }

  /** 设置初始值（只在不存在时写，绝不覆盖已有值）。 */
  ensureAffinity(originKey, personId, initial) {
    const ts = this._ts();
    this.db
      .prepare(
        `INSERT INTO affinity (origin_key, person_id, value, first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(origin_key, person_id) DO NOTHING`
      )
      .run(originKey, personId, initial, ts, ts);
    return this.getAffinity(originKey, personId);
  }

  /**
   * 最近一条流水。用于「空操作去重」：
   * 已在上限时 AI 仍反复提案会写出大量 applied=0 的垃圾流水，
   * 旧引擎正是这样被刷了 131 条 100/100（见对话总结的考古结论）。
   */
  lastAffinityLog(originKey, personId) {
    const row = this.db
      .prepare(
        `SELECT * FROM affinity_log
          WHERE origin_key = ? AND person_id = ?
          ORDER BY at DESC, id DESC LIMIT 1`
      )
      .get(originKey, personId);
    return row ?? null;
  }

  affinityHistory({ originKey, personId, limit = 50 } = {}) {
    const conditions = [];
    const values = [];
    if (originKey) { conditions.push('origin_key = ?'); values.push(originKey); }
    if (personId) { conditions.push('person_id = ?'); values.push(personId); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.db
      .prepare(`SELECT * FROM affinity_log ${where} ORDER BY at DESC, id DESC LIMIT ?`)
      .all(...values, limit);
  }

  getSwitch(scope) {
    const row = this.db.prepare('SELECT * FROM affinity_switch WHERE scope = ?').get(scope);
    return row ?? null;
  }

  setSwitch(scope, enabled, note) {
    const ts = this._ts();
    this.db
      .prepare(
        `INSERT INTO affinity_switch (scope, enabled, note, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET
           enabled    = excluded.enabled,
           note       = COALESCE(excluded.note, affinity_switch.note),
           updated_at = excluded.updated_at`
      )
      .run(scope, enabled ? 1 : 0, note ?? null, ts);
    return this.getSwitch(scope);
  }

  listSwitches() {
    return this.db.prepare('SELECT * FROM affinity_switch ORDER BY scope').all();
  }

  /** 好感度总览，供 /api/stats 与 CLI 用。 */
  affinityStats() {
    const tracks = this.db.prepare('SELECT COUNT(*) AS c FROM affinity').get().c;
    const byBandRows = this.db
      .prepare(
        `SELECT CASE
                  WHEN value >= 80 THEN '亲密'
                  WHEN value >= 60 THEN '好友'
                  WHEN value >= 40 THEN '熟'
                  WHEN value >= 20 THEN '认识'
                  ELSE '陌生'
                END AS band,
                COUNT(*) AS c
           FROM affinity GROUP BY band`
      )
      .all();
    const byBand = {};
    for (const row of byBandRows) byBand[row.band] = row.c;

    const switches = {};
    for (const row of this.listSwitches()) switches[row.scope] = !!row.enabled;

    return { tracks, byBand, switches };
  }

  // ── 世界书（World Book）────────────────────────────────────────────
  // 本层只负责「读写 + FTS 索引维护」，不做匹配判定、不做预算裁剪 ——
  // 匹配规则的唯一实现在 worldbook.js（纯函数，可单测）。

  /** worldbook_entry 的 camelCase → snake_case 列名映射（upsert 用）。 */
  static get WORLDBOOK_COLUMNS() {
    return {
      id: 'id',
      bookId: 'book_id',
      title: 'title',
      enabled: 'enabled',
      content: 'content',
      primaryKeywords: 'primary_keywords',
      secondaryKeywords: 'secondary_keywords',
      activationLogic: 'activation_logic',
      constant: 'constant',
      recursive: 'recursive',
      maxRecursiveDepth: 'max_recursive_depth',
      caseSensitive: 'case_sensitive',
      wholeWord: 'whole_word',
      regex: 'regex',
      exclusiveGroup: 'exclusive_group',
      allowMultipleInGroup: 'allow_multiple_in_group',
      priority: 'priority',
      sortOrder: 'sort_order',
      charBudget: 'char_budget',
      cooldownTurns: 'cooldown_turns',
      minActivationScore: 'min_activation_score',
      scope: 'scope_json',
      tags: 'tags',
      notes: 'notes',
      source: 'source',
    };
  }

  /**
   * 重建某条目的 FTS 索引。
   * ★ 必须先删后插：FTS5 普通表没有主键约束，直接 INSERT 会留下两份 tokens，
   *   条目改一次关键词就多一份索引，越改越脏（检索结果里同一条会重复出现）。
   */
  _reindexWorldBookEntry(entryId, indexText) {
    this.db.prepare('DELETE FROM worldbook_fts WHERE entry_id = ?').run(entryId);
    const tokens = tokenize(indexText ?? '');
    if (!tokens) return;
    this.db
      .prepare('INSERT INTO worldbook_fts(entry_id, tokens) VALUES (?, ?)')
      .run(entryId, tokens);
  }

  /**
   * 新建/更新一个世界书条目（upsert）。主表与 FTS 必须原子。
   * @param {object} input camelCase 字段（见 WORLDBOOK_COLUMNS）
   * @returns {object|null} 归一化后的条目
   */
  upsertWorldBookEntry(input = {}) {
    const id = String(input.id ?? '').trim();
    if (!id) throw new Error('世界书条目缺少 id');

    const colMap = Store.WORLDBOOK_COLUMNS;
    const ts = this._ts();
    const existing = this.db.prepare('SELECT * FROM worldbook_entry WHERE id = ?').get(id);

    const jsonCols = new Set(['primary_keywords', 'secondary_keywords', 'tags', 'scope_json']);
    const boolCols = new Set([
      'enabled', 'constant', 'recursive', 'case_sensitive', 'whole_word', 'regex', 'allow_multiple_in_group',
    ]);

    const values = {};
    for (const [key, col] of Object.entries(colMap)) {
      if (input[key] === undefined) continue;
      let v = input[key];
      if (jsonCols.has(col)) {
        v = typeof v === 'string' ? v : JSON.stringify(v ?? (col === 'scope_json' ? {} : []));
      } else if (boolCols.has(col)) {
        v = v ? 1 : 0;
      } else if (col === 'char_budget') {
        v = v === null || v === '' ? null : Number(v);
      } else if (['priority', 'sort_order', 'cooldown_turns', 'min_activation_score', 'max_recursive_depth'].includes(col)) {
        v = Number(v) || 0;
      } else if (v === null || v === undefined) {
        v = null;
      } else {
        v = String(v);
      }
      values[col] = v;
    }

    this._tx(() => {
      if (!existing) {
        // 新建：缺的列用 schema 默认值（title/content 是 NOT NULL，调用方必须给）
        const cols = Object.keys(values);
        const placeholders = cols.map(() => '?').join(', ');
        this.db
          .prepare(
            `INSERT INTO worldbook_entry (${cols.join(', ')}, created_at, updated_at)
             VALUES (${placeholders}, ?, ?)`
          )
          .run(...cols.map((c) => values[c]), ts, ts);
      } else {
        const cols = Object.keys(values);
        const sets = cols.map((c) => `${c} = ?`).join(', ');
        this.db
          .prepare(`UPDATE worldbook_entry SET ${sets}, updated_at = ? WHERE id = ?`)
          .run(...cols.map((c) => values[c]), ts, id);
      }

      const row = this.db.prepare('SELECT * FROM worldbook_entry WHERE id = ?').get(id);
      this._reindexWorldBookEntry(id, indexTextForEntry(row));
    });

    return this.getWorldBookEntry(id);
  }

  /** 软删：只把 enabled 置 0，条目与历史记账都留着（可恢复、可追溯）。 */
  setWorldBookEntryEnabled(id, enabled) {
    const ts = this._ts();
    const info = this.db
      .prepare('UPDATE worldbook_entry SET enabled = ?, updated_at = ? WHERE id = ?')
      .run(enabled ? 1 : 0, ts, String(id));
    return info.changes > 0;
  }

  /** 硬删（含 FTS 与记账）。CLI/测试用；HTTP 只暴露软删。 */
  deleteWorldBookEntry(id) {
    const key = String(id);
    return this._tx(() => {
      this.db.prepare('DELETE FROM worldbook_fts WHERE entry_id = ?').run(key);
      this.db.prepare('DELETE FROM worldbook_injection WHERE entry_id = ?').run(key);
      const info = this.db.prepare('DELETE FROM worldbook_entry WHERE id = ?').run(key);
      return info.changes > 0;
    });
  }

  getWorldBookEntry(id) {
    const row = this.db.prepare('SELECT * FROM worldbook_entry WHERE id = ?').get(String(id));
    return row ? normalizeEntryRow(row) : null;
  }

  /**
   * 列出条目（管理/调试用）。
   * @param {{bookId?:string, q?:string, limit?:number, includeDisabled?:boolean}} p
   */
  listWorldBookEntries({ bookId, q, limit = 200, includeDisabled = true } = {}) {
    const conditions = [];
    const values = [];
    if (!includeDisabled) conditions.push('enabled = 1');
    if (bookId) { conditions.push('book_id = ?'); values.push(String(bookId)); }

    const query = String(q ?? '').trim();
    let rows;
    if (query) {
      // 有 q 时走 FTS（同样是 bigram），否则 LIKE 对中文只有「整串子串」一种能力。
      // ★ 同 searchWorldBookCandidates：MATCH 左侧必须是真表名，不能写别名。
      const tokens = tokenize(query);
      if (tokens) {
        const idRows = this.db
          .prepare('SELECT entry_id FROM worldbook_fts WHERE worldbook_fts MATCH ? LIMIT ?')
          .all(tokens, Math.max(1, Number(limit) || 200));
        const ids = idRows.map((r) => String(r.entry_id)).filter(Boolean);
        if (ids.length > 0) {
          const where = conditions.length ? `AND ${conditions.join(' AND ')}` : '';
          rows = this.db
            .prepare(
              `SELECT * FROM worldbook_entry
                WHERE id IN (${placeholders(ids.length)}) ${where}
                ORDER BY priority DESC, sort_order ASC, updated_at DESC
                LIMIT ?`
            )
            .all(...ids, ...values, limit);
        } else {
          rows = [];
        }
      }
    }
    if (!rows) {
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      rows = this.db
        .prepare(
          `SELECT * FROM worldbook_entry ${where}
            ORDER BY priority DESC, sort_order ASC, updated_at DESC LIMIT ?`
        )
        .all(...values, limit);
    }
    return rows.map(normalizeEntryRow);
  }

  worldBookStats() {
    const total = this.db.prepare('SELECT COUNT(*) AS c FROM worldbook_entry').get().c;
    const enabled = this.db.prepare('SELECT COUNT(*) AS c FROM worldbook_entry WHERE enabled = 1').get().c;
    const injections = this.db.prepare('SELECT COUNT(*) AS c FROM worldbook_injection').get().c;
    const books = this.db.prepare('SELECT COUNT(*) AS c FROM worldbook_book').get().c;
    return { books, total, enabled, disabled: total - enabled, injections };
  }

  /**
   * FTS5 粗筛候选条目。
   *
   * ★ 这里【只做召回】，不做精确判定：精确判定在 worldbook.js 的 evaluateEntry。
   *   用 OR 语义是刻意的 —— AND 会把 activation_logic=any 的条目全漏掉。
   * ★ 返回的候选【包含 enabled=0 的条目】：让 evaluateEntry 去判 disabled，
   *   这样调试视图能明确区分「没命中」和「被禁用」。
   * ★ constant 条目也要能被捞到：调用方另有一路（listConstantWorldBookEntries）。
   * ★ FTS5 的 MATCH 左侧【必须是真表名】，不能写别名（写成 `f MATCH ?` 会报
   *   `no such column: f`）—— 所以这里先用子查询把 id 捞出来，再回主表取行。
   *   两段式还有个好处：MATCH 只跑在 FTS 表上，不必和主表做 join 再过滤。
   */
  searchWorldBookCandidates(scanText, limit = 120) {
    const query = buildFtsQuery(scanText);
    if (!query) return [];
    const cap = Math.max(1, Number(limit) || 120);
    const idRows = this.db
      .prepare('SELECT entry_id FROM worldbook_fts WHERE worldbook_fts MATCH ? LIMIT ?')
      .all(query, cap);
    const ids = idRows.map((r) => String(r.entry_id)).filter(Boolean);
    if (ids.length === 0) return [];
    const rows = this.db
      .prepare(`SELECT * FROM worldbook_entry WHERE id IN (${placeholders(ids.length)})`)
      .all(...ids);
    return rows.map(normalizeEntryRow);
  }

  /** 常驻条目（constant=1）：不参与关键词匹配，每轮都该被考虑。 */
  listConstantWorldBookEntries(limit = 200) {
    const rows = this.db
      .prepare(
        `SELECT * FROM worldbook_entry WHERE constant = 1
          ORDER BY priority DESC, sort_order ASC LIMIT ?`
      )
      .all(Math.max(1, Number(limit) || 200));
    return rows.map(normalizeEntryRow);
  }

  /**
   * 注入记账（按会话、不跨会话共享；主键 (origin_key, entry_id)）。
   * @param {{originKey:string, entryIds:string[], turn:number}} p
   */
  recordWorldBookInjection({ originKey, entryIds, turn } = {}) {
    const key = String(originKey ?? '').trim();
    const ids = (Array.isArray(entryIds) ? entryIds : []).map(String).filter(Boolean);
    if (!key || ids.length === 0) return 0;
    const t = Number.isFinite(Number(turn)) ? Math.trunc(Number(turn)) : 0;
    const ts = this._ts();

    return this._tx(() => {
      const stmt = this.db.prepare(
        `INSERT INTO worldbook_injection (origin_key, entry_id, last_turn, last_injected_at, inject_count)
         VALUES (?, ?, ?, ?, 1)
         ON CONFLICT(origin_key, entry_id) DO UPDATE SET
           last_turn        = excluded.last_turn,
           last_injected_at = excluded.last_injected_at,
           inject_count     = worldbook_injection.inject_count + 1`
      );
      for (const id of ids) stmt.run(key, id, t, ts);
      return ids.length;
    });
  }

  /** 某会话的注入记账（调试/诊断用）。 */
  listWorldBookInjections(originKey, limit = 200) {
    if (originKey) {
      return this.db
        .prepare(
          `SELECT * FROM worldbook_injection WHERE origin_key = ?
            ORDER BY last_injected_at DESC LIMIT ?`
        )
        .all(String(originKey), Math.max(1, Number(limit) || 200));
    }
    return this.db
      .prepare('SELECT * FROM worldbook_injection ORDER BY last_injected_at DESC LIMIT ?')
      .all(Math.max(1, Number(limit) || 200));
  }
}
