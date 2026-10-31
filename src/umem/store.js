import { createHash } from 'node:crypto';
import { tokenize } from '../memory/tokenize.js';
import { normalizeEntryRow, indexTextForEntry, buildFtsQuery } from './worldbook.js';
import { effectiveSensitivity, maxSensitivity } from './domain/sensitivityPolicy.js';
import { resolveNextExpiresAt, ttlForKind } from './domain/expires.js';
import { DEDUPE_PREDICATE, uniqueIndexSql } from './domain/memoryKey.js';
import { openDatabase, applyCanonicalSchema, assertSqliteCapabilities } from './storage/db.js';
import { runInTransaction } from './storage/tx.js';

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
    this.db = openDatabase(dbPath);
    this.now = now ?? (() => Date.now());
    // 事务嵌套深度由 storage/tx.js 维护：>0 表示已在外层事务里，内层直接加入。
    this._txState = { depth: 0 };
  }

  init() {
    // ★ 先做能力自检，再执行 schema：
    //   schema 里的 FTS5 contentless_delete 在旧 SQLite 上会以晦涩的语法错误失败，
    //   这里提前给出「缺什么、要多少版本」的明确错误。
    this._checkSqliteCapabilities();
    applyCanonicalSchema(this.db);
    this._runMigrations();
    // ★ 迁移报告持久化在 migration_report 表里；启动时回填到内存，重启后仍可读。
    this._loadMigrationReports();
    return this;
  }

  /**
   * 从 migration_report 表回填最近一次报告到 `this.migrationReports`
   * （按 migration_id 取最新一条）。重启后依然能读到上一轮结果。
   */
  _loadMigrationReports() {
    this.migrationReports = {};
    const rows = this.db
      .prepare('SELECT * FROM migration_report ORDER BY id ASC')
      .all();
    for (const row of rows) {
      this.migrationReports[row.migration_id] = this._mapMigrationReportRow(row);
    }
  }

  _mapMigrationReportRow(row) {
    const parse = (raw, fallback) => {
      try {
        return raw == null ? fallback : JSON.parse(raw);
      } catch {
        return fallback;
      }
    };
    return {
      id: row.id,
      migrationId: row.migration_id,
      runAt: row.run_at,
      mergedGroups: row.merged_groups,
      mergedRows: row.merged_rows,
      conflicts: row.conflicts,
      permanentSensitive: row.permanent_sensitive,
      expiresPolicies: parse(row.expires_policies, {}),
      groups: parse(row.detail, []),
    };
  }

  /** 历史迁移/修复报告（持久化，按时间倒序）。 */
  listMigrationReports(limit = 20) {
    const cap = Math.max(1, Math.min(500, Number(limit) || 20));
    return this.db
      .prepare('SELECT * FROM migration_report ORDER BY id DESC LIMIT ?')
      .all(cap)
      .map((row) => this._mapMigrationReportRow(row));
  }

  /**
   * 写一条迁移报告；与同 migration_id 的上一条结果完全相同时跳过（幂等）。
   * @returns {object|null} 写入的行；被去重时返回 null
   */
  _persistMigrationReport({ migrationId, summary }) {
    const groups = summary.groups ?? [];
    const detail = JSON.stringify(groups);
    const expiresPolicies = summary.expiresPolicies ?? {};
    const signature = JSON.stringify([
      migrationId,
      summary.mergedGroups,
      summary.mergedRows,
      summary.conflicts,
      summary.permanentSensitive,
      expiresPolicies,
      detail,
    ]);

    const last = this.db
      .prepare('SELECT signature FROM migration_report WHERE migration_id = ? ORDER BY id DESC LIMIT 1')
      .get(migrationId);
    if (last && last.signature === signature) return null;

    const runAt = this._ts();
    const info = this.db
      .prepare(
        `INSERT INTO migration_report
           (migration_id, run_at, merged_groups, merged_rows, conflicts,
            permanent_sensitive, expires_policies, detail, signature)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        migrationId,
        runAt,
        summary.mergedGroups,
        summary.mergedRows,
        summary.conflicts,
        summary.permanentSensitive,
        JSON.stringify(expiresPolicies),
        detail,
        signature
      );

    const report = {
      id: Number(info.lastInsertRowid),
      migrationId,
      runAt,
      mergedGroups: summary.mergedGroups,
      mergedRows: summary.mergedRows,
      conflicts: summary.conflicts,
      permanentSensitive: summary.permanentSensitive,
      expiresPolicies,
      groups,
    };
    // 同步内存视图：调用方无需区分「本轮刚写」与「重启后从表里回填」。
    this.migrationReports = this.migrationReports ?? {};
    this.migrationReports[migrationId] = report;
    return report;
  }

  /**
   * SQLite 能力自检：FTS5 + contentless_delete（>= 3.43）。
   * 只用临时虚拟表探测，不触碰任何业务数据。
   */
  _checkSqliteCapabilities() {
    assertSqliteCapabilities(this.db);
  }

  /**
   * 结构迁移。每次 init 都会调用，已执行的迁移按 schema_migration 里的 id 跳过。
   *
   * 约束：
   * - 每条迁移整体在一个事务里，失败则整条回滚且不记账（下次启动重试）。
   * - 只做「幂等可重入」的改数据动作：合并重复行本身按 id 分组，重复执行无副作用。
   */
  _runMigrations() {
    const migrations = [
      {
        id: '2026-10-23-01-memory-dedup-key',
        up: () => this._migrateMemoryDedupKey({ migrationId: '2026-10-23-01-memory-dedup-key' }),
      },
      {
        // ★ 旧迁移缺陷修复：对「已经跑过 01」的库再执行一次合并扫描。
        //   01 的规则（任意 NULL → 永久、冲突只留第一值且不脱敏）已被 02 取代；
        //   02 会按新规则处理仍存在的重复行，并记录 expires 策略与冲突指纹。
        //   注意：01 阶段已经丢失的字段值无法自动恢复（见 README 升级说明）。
        id: '2026-10-24-02-merge-hardening',
        up: () => this.repairMemoryDedup({ migrationId: '2026-10-24-02-merge-hardening' }),
      },
    ];

    const applied = new Set(
      this.db.prepare('SELECT id FROM schema_migration').all().map((row) => row.id)
    );
    // 迁移结果（合并组数 / 冲突数）留档，供测试与运维核对。
    this.migrationReports = this.migrationReports ?? {};
    for (const migration of migrations) {
      if (applied.has(migration.id)) continue;
      this._tx(() => {
        const report = migration.up();
        this.migrationReports[migration.id] = report ?? null;
        this.db
          .prepare('INSERT INTO schema_migration (id, applied_at) VALUES (?, ?)')
          .run(migration.id, this._ts());
      });
    }
  }

  /**
   * 迁移：把「应用层去重键」和「数据库唯一约束」统一到 (kind, subject, text)。
   *
   * 背景：旧唯一索引是 (origin_key, kind, text) WHERE origin_key IS NOT NULL，
   * 而 remember() 按 (kind, subject, text) 去重。两者语义不一致的直接后果：
   * 同一来源、同一正文、不同 subject 时应用层查不到 → INSERT → 撞唯一约束 → 500。
   *
   * 步骤：
   * 1. 合并 (kind, subject, text) 相同的行（历史库可能因旧索引/直接 SQL 出现重复）；
   * 2. 删掉旧索引；
   * 3. 建新唯一索引（排除软删除行，与 remember() 的 status != 'deleted' 对齐）。
   *
   * 合并规则（保守，不丢信息）：保留 id 最小的一行；sensitivity 取最大；
   * 只要有一行是 active，合并结果就是 active；created_at 取最早、updated_at 取最晚；
   * expires_at / last_used_at / origin_* / evidence* / extra 取「保留行优先，空则用其他行的值」。
   */
  _migrateMemoryDedupKey(options = {}) {
    // 可重入事务：迁移外层已有 _tx 时直接加入；CLI 直接调用时也能整体原子。
    return this._tx(() => this._migrateMemoryDedupBody(options));
  }

  _migrateMemoryDedupBody({ migrationId = 'repair-dedup' } = {}) {
    const groups = new Map();
    const rows = this.db
      .prepare(`SELECT * FROM memory WHERE ${DEDUPE_PREDICATE} ORDER BY id ASC`)
      .all();
    for (const row of rows) {
      const key = JSON.stringify([row.kind, row.subject, row.text]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }

    const summary = {
      migrationId,
      groupsTotal: groups.size,
      mergedGroups: 0,
      mergedRows: 0,
      conflicts: 0,
      expiresPolicies: {},
      permanentSensitive: 0,
      newPermanentSensitive: 0,
      groups: [],
    };

    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const [keep, ...rest] = group;
      const mergedIds = rest.map((row) => row.id);

      let sensitivity = keep.sensitivity;
      let status = keep.status;
      let createdAt = keep.created_at;
      let updatedAt = keep.updated_at;
      let lastUsedAt = keep.last_used_at;

      for (const row of rest) {
        sensitivity = Math.max(sensitivity, row.sensitivity);
        if (row.status === 'active') status = 'active';
        createdAt = Math.min(createdAt, row.created_at);
        updatedAt = Math.max(updatedAt, row.updated_at);
        if (row.last_used_at != null) lastUsedAt = Math.max(lastUsedAt ?? 0, row.last_used_at);
      }

      // ★ expires_at 合并策略（2026-10-24-02 起）：
      //   1) 组内存在【未过期】的时间 → 取最晚的未过期时间（保证合并后仍然可见）；
      //   2) 全部已过期（且存在非空值）→ 取最晚的过期时间（如实保留过期状态）；
      //   3) 组内全是 NULL → NULL（本来就没有过期策略）。
      //   ★ 有限 TTL 优先于「永久」：不再因为某一行是 NULL 就把整条记忆永久化，
      //     敏感内容尤其不能靠一次合并在过期语义上「升级」为永久保留。
      const expiryValues = [keep.expires_at, ...rest.map((row) => row.expires_at)]
        .filter((v) => v != null)
        .map(Number);
      const now = this._ts();
      let expiresAt;
      let expiresPolicy;
      if (expiryValues.length === 0) {
        expiresAt = null;
        expiresPolicy = 'all-null';
      } else {
        const future = expiryValues.filter((v) => v > now);
        if (future.length > 0) {
          expiresAt = Math.max(...future);
          expiresPolicy = 'future-max';
        } else {
          expiresAt = Math.max(...expiryValues);
          expiresPolicy = 'expired-max';
        }
      }
      summary.expiresPolicies[expiresPolicy] =
        (summary.expiresPolicies[expiresPolicy] ?? 0) + 1;

      // ★ 冲突不能静默丢弃，但审计里【不允许复制原文】：
      //   只记录字段名、值的长度、SHA-256 指纹（前 12 位）和来源 id。
      //   足够人工定位「合并了哪几条、哪个字段不一致」，又不会把 evidence / extra
      //   这类敏感内容再抄一份进 audit 表。
      const conflicts = {};
      const digest = (value) =>
        createHash('sha256').update(String(value)).digest('hex').slice(0, 12);

      const pickScalar = (field) => {
        const values = [keep[field], ...rest.map((row) => row[field])]
          .filter((v) => v != null && v !== '')
          .map(String);
        if (values.length === 0) return null;
        const distinct = [...new Set(values)];
        if (distinct.length > 1) {
          conflicts[field] = {
            count: distinct.length,
            lengths: distinct.map((v) => v.length),
            hashes: distinct.map(digest),
            kept: keep[field] != null ? digest(keep[field]) : null,
          };
        }
        return keep[field] ?? distinct[0];
      };

      const originKey = pickScalar('origin_key');
      const originKind = pickScalar('origin_kind');
      const evidence = pickScalar('evidence');
      const evidenceRef = pickScalar('evidence_ref');

      // extra：浅合并（保留行优先），冲突键记入 conflicts.extra
      const parseExtra = (raw) => {
        if (raw == null || raw === '') return null;
        try {
          const parsed = JSON.parse(raw);
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      };

      const extraRows = [keep, ...rest].map((row) => ({
        raw: row.extra,
        obj: parseExtra(row.extra),
      }));
      const mergedExtra = { ...(extraRows[0].obj ?? {}) };
      for (const item of extraRows.slice(1)) {
        if (!item.obj) {
          if (item.raw != null && item.raw !== '') {
            conflicts.extra = conflicts.extra ?? { count: 0, unparseable: 0, keys: [] };
            conflicts.extra.unparseable += 1;
          }
          continue;
        }
        for (const [key, value] of Object.entries(item.obj)) {
          if (!(key in mergedExtra)) {
            mergedExtra[key] = value;
          } else if (JSON.stringify(mergedExtra[key]) !== JSON.stringify(value)) {
            conflicts.extra = conflicts.extra ?? { count: 0, unparseable: 0, keys: [] };
            if (!conflicts.extra.keys.includes(key)) conflicts.extra.keys.push(key);
          }
        }
      }
      if (conflicts.extra) conflicts.extra.count = conflicts.extra.keys.length;

      const extraJson =
        Object.keys(mergedExtra).length > 0
          ? JSON.stringify(mergedExtra)
          : (keep.extra ?? rest.find((row) => row.extra != null)?.extra ?? null);

      this.db
        .prepare(
          `UPDATE memory
              SET sensitivity = ?, status = ?, created_at = ?, updated_at = ?,
                  expires_at = ?, last_used_at = ?,
                  origin_key = ?, origin_kind = ?, evidence = ?, evidence_ref = ?, extra = ?
            WHERE id = ?`
        )
        .run(
          sensitivity,
          status,
          createdAt,
          updatedAt,
          expiresAt,
          lastUsedAt,
          originKey,
          originKind,
          evidence,
          evidenceRef,
          extraJson,
          keep.id
        );

      for (const row of rest) {
        this.db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(row.id);
        this.db.prepare('DELETE FROM memory WHERE id = ?').run(row.id);
      }

      // 保留行的索引可能因为历史写入失败而缺失/过期，这里按最终正文重建一次。
      this.db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(keep.id);
      const tokens = tokenize(keep.text ?? '');
      this.db
        .prepare('INSERT INTO memory_fts(rowid, text_tokens) VALUES (?, ?)')
        .run(keep.id, tokens);

      // ★ 冲突留痕写入审计：只含字段名、长度、指纹、来源 id 与过期策略，不含原文。
      if (Object.keys(conflicts).length > 0) {
        summary.conflicts += 1;
        this.audit({
          actor: 'system',
          action: 'migration-merge',
          target: String(keep.id),
          detail: {
            mergedIds,
            conflicts,
            expiresPolicy,
            sensitivity,
            status,
          },
        });
      }

      // ★ 每个【实际发生】的合并组都留一条精简策略记录（即使没有字段冲突）。
      //   这样 expiresPolicy 不再只存在于内存报告里，重启后仍可查。
      summary.groups.push({
        keptId: keep.id,
        mergedIds,
        expiresPolicy,
        sensitivity,
        status,
        conflictFields: Object.keys(conflicts),
      });

      summary.mergedGroups += 1;
      summary.mergedRows += rest.length;
    }

    // 敏感且「永久有效」的条目：不自动改数据（可能本来就无过期策略），
    // 但登记 id 供运维复核 —— 旧迁移可能把敏感记忆误合并成永久保留。
    // ★ 审计去重：只登记「历史上从未登记过」的 id，重复 repair 不再追加相同的审计。
    const sensitive = this.db
      .prepare(
        "SELECT id FROM memory WHERE status = 'active' AND sensitivity >= 2 AND expires_at IS NULL LIMIT 50"
      )
      .all()
      .map((row) => row.id);
    summary.permanentSensitive = sensitive.length;
    summary.newPermanentSensitive = this._recordPermanentSensitiveAudit(sensitive);

    this.db.exec('DROP INDEX IF EXISTS uq_memory_origin_kind_text');
    this.db.exec(uniqueIndexSql());

    // ★ 持久化迁移报告（与合并同一事务；结果完全相同则不重复写）。
    const persisted = this._persistMigrationReport({ migrationId, summary });
    summary.reportId = persisted ? persisted.id : null;

    return summary;
  }

  /**
   * 只为「历史上没登记过」的敏感永久条目写审计，避免重复 repair 制造重复审计。
   * @returns {number} 本次新登记的条目数
   */
  _recordPermanentSensitiveAudit(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return 0;

    const seen = new Set();
    const rows = this.db
      .prepare("SELECT detail FROM audit WHERE action = 'migration-audit' AND target IS NULL")
      .all();
    for (const row of rows) {
      try {
        const detail = JSON.parse(row.detail);
        if (detail && detail.kind === 'permanent-sensitive' && Array.isArray(detail.ids)) {
          for (const id of detail.ids) seen.add(Number(id));
        }
      } catch {
        // 坏审计行忽略
      }
    }

    const fresh = ids.filter((id) => !seen.has(Number(id)));
    if (fresh.length === 0) return 0;

    this.audit({
      actor: 'system',
      action: 'migration-audit',
      target: null,
      detail: { kind: 'permanent-sensitive', count: fresh.length, ids: fresh },
    });
    return fresh.length;
  }

  /**
   * 幂等的数据修复入口：按当前合并规则重扫重复行并重建索引。
   * 供 `2026-10-24-02-merge-hardening` 迁移与 CLI 修复命令共用。
   */
  repairMemoryDedup({ migrationId = 'cli-repair' } = {}) {
    return this._migrateMemoryDedupKey({ migrationId });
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

  remember(input = {}, { onOutcome } = {}) {
    const {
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
    } = input ?? {};
    // ★ 必须区分「没传 expiresAt」与「显式传 null」：
    //   前者沿用已有过期时间 / 按 kind 的默认 TTL；后者是调用方要求清除过期时间。
    //   解构本身会丢掉这个区别，所以只能看原始对象上有没有这个键。
    const hasExpiresAt = Object.prototype.hasOwnProperty.call(input ?? {}, 'expiresAt');
    const ts = this._ts();
    const s = effectiveSensitivity({ sensitivity, originKind });

    const extraJson = extra != null ? JSON.stringify(extra) : null;
    const evidenceJson =
      evidence != null
        ? typeof evidence === 'string'
          ? evidence
          : JSON.stringify(evidence)
        : null;

    // ★ 语义去重（upsert）：同 (kind, subject, text) 视为【同一条记忆】，无论来自哪个会话。
    //
    //   为什么按这个键：同一条记忆会从多个会话写进来（私聊/群聊），只按来源去重会堆成多份
    //   （实测一条印象堆了 4 份，来自 2 个私聊 + 2 个群）。
    //   为什么不含 origin_key：来源是「这条记忆从哪听来的」，会随新会话变化，
    //   不是身份的一部分；subject 才是（这条记忆关于谁，不同主体的同一句话是两条记忆）。
    //
    //   ★ 这个键【必须】与唯一索引 uq_memory_kind_subject_text 完全一致：
    //     索引是 (kind, subject, text) WHERE status <> 'deleted'（见 _migrateMemoryDedupKey）。
    //     旧索引按 (origin_key, kind, text)，会出现「应用层查不到 → INSERT → 撞约束」的 500。
    const kindValue = kind ?? 'note';
    const subjectValue = subject ?? 'self';
    const textValue = text ?? '';

    // ★ 默认过期（安全网）：thought/topic 这类"待办"如果调用方没给过期时间，就按 kind 给一个。
    //   为什么必须有：实测库里有 181 小时前、且 expires_at 为 NULL 的待办，
    //   每轮唤醒都被注入，AI 反复去补。显式传了 expiresAt 就尊重调用方。
    const ttlDefault = ttlForKind(kindValue);

    // ★ 整个 remember 必须原子：同标签顶替、去重命中/插入、FTS 写入、审计，任一步失败都要回滚。
    //   否则会出现「主表写了但检索不到」「索引写了但主表没有」这类不可恢复的不一致。
    return this._tx(() => {
      // ★ 同标签话题「顶替」：形如「【群外状态】…」的每日状态更新会一天堆一条。
      //   同一作者、同一开头标签【X】的旧话题，在新的一条写入时归档。
      //   ★ 必须排除 text 完全相同的那条 —— 否则"重复写同一条"会先被归档、再被 upsert 命中，
      //     结果留在 archived 状态里看不见了。
      const tag = (String(textValue).match(/^【([^】]{1,12})】/) || [])[1];
      if (kindValue === 'topic' && tag) {
        this.db
          .prepare(
            `UPDATE memory SET status = 'archived', updated_at = ?
              WHERE kind = 'topic' AND author = ? AND status = 'active' AND text LIKE ? AND text != ?`
          )
          .run(ts, author, `【${tag}】%`, String(textValue));
      }

      // ★ 命中范围包含 archived 与已过期行：
      //   - 若排除它们，新写入会撞唯一索引（索引不区分 active/archived）；
      //   - 若命中后只改时间不改状态，就会出现「更新成功但永远看不见」的静默失败。
      const existing = this.db
        .prepare(
          'SELECT * FROM memory WHERE kind = ? AND subject = ? AND text = ? AND status != ? ORDER BY id LIMIT 1'
        )
        .get(kindValue, subjectValue, textValue, 'deleted');

      if (existing) {
        // 重新写入 = 这条记忆重新出现：
        // - archived（被同标签顶替 / 手动归档）→ 重新激活；
        // - 已过期 → 续期（有默认 TTL 的按 TTL 续；没有的则清空过期时间，让它重新可见）；
        // - 仍在有效期内且调用方没给新时间 → 保留原过期时间，不擅自延长；
        // - 调用方显式给了 expiresAt → 以调用方为准。
        // 注意：deleted 不在此分支（查询已排除），所以「遗忘过的记忆」不会被这条路径复活。
        const wasArchived = existing.status === 'archived';
        const wasExpired =
          existing.expires_at != null && Number(existing.expires_at) <= ts;

        const nextExpiresAt = resolveNextExpiresAt({
          hasExpiresAt,
          expiresAt,
          existingExpiresAt: existing.expires_at,
          wasExpired,
          ttlDefault,
          now: ts,
          toTimestamp,
        });

        this.db
          .prepare(
            `UPDATE memory
                SET sensitivity  = ?,
                    origin_key   = COALESCE(?, origin_key),
                    origin_kind  = COALESCE(?, origin_kind),
                    status       = ?,
                    expires_at   = ?,
                    updated_at   = ?,
                    last_used_at = ?
              WHERE id = ?`
          )
          .run(
            maxSensitivity(existing.sensitivity, s),
            originKey ?? null,
            originKind ?? null,
            wasArchived ? 'active' : existing.status,
            nextExpiresAt,
            ts,
            ts,
            existing.id
          );

        this.audit({
          actor: author ?? 'system',
          action: 'remember',
          target: String(existing.id),
          detail: {
            kind: kindValue,
            updated: true,
            reactivated: wasArchived,
            renewed: wasExpired && nextExpiresAt != null,
            expiresCleared: hasExpiresAt && expiresAt == null,
          },
        });

        onOutcome?.(wasArchived ? 'reactivated' : wasExpired ? 'renewed' : 'updated');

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
        kindValue,
        subjectValue,
        author ?? 'system',
        textValue,
        s,
        originKey ?? null,
        originKind ?? null,
        evidenceJson,
        evidenceRef ?? null,
        extraJson,
        'active',
        ts,
        ts,
        // 显式给值才覆盖：null = 不设过期；未提供 = 按 kind 的默认 TTL
        // （见上面的 DEFAULT_TTL_MS 注释）
        hasExpiresAt
          ? (expiresAt == null ? null : toTimestamp(expiresAt))
          : (ttlDefault ? ts + ttlDefault : null)
      );

      const idRow = this.db.prepare('SELECT last_insert_rowid() AS id').get();
      const id = idRow.id;

      const tokens = tokenize(textValue);
      this.db
        .prepare('INSERT INTO memory_fts(rowid, text_tokens) VALUES (?, ?)')
        .run(id, tokens);

      this.audit({
        actor: author ?? 'system',
        action: 'remember',
        target: String(id),
        detail: { kind: kindValue, updated: false },
      });

      onOutcome?.('created');

      return this.getMemory(id);
    });
  }

  getMemory(id) {
    const stmt = this.db.prepare('SELECT * FROM memory WHERE id = ?');
    const row = stmt.get(id);
    return row ?? null;
  }

  /**
   * 按应用层去重键 `(kind, subject, text)` 查一行（含 archived / 已过期，排除 deleted）。
   *
   * 为什么需要独立方法：replace 必须在写新行前判断「新正文是否已经是另一条记忆」，
   * 否则 upsert 会命中旧行而不是新建，调用方看到的结果与预期不符。SQL 只留在 storage 层。
   */
  findMemoryByKey({ kind, subject, text }) {
    return this.db
      .prepare(
        'SELECT * FROM memory WHERE kind = ? AND subject = ? AND text = ? AND status != ? ORDER BY id LIMIT 1'
      )
      .get(kind, subject, text, 'deleted') ?? null;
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
    // 唯一实现已搬到 storage/tx.js；这里只维护深度计数状态以兼容旧调用。
    return runInTransaction(this.db, this._txState, fn);
  }

  /** 公开事务入口：service 层用它把「多个 store 调用 + 审计」包成一个原子操作。 */
  transaction(fn) {
    return this._tx(fn);
  }

  forget(id) {
    // 主表与 FTS 必须同生同灭：先删索引再删主表，任一步失败整体回滚。
    // 反过来（先删主表）一旦索引删除失败，就会留下指向空洞的孤儿索引，污染检索结果。
    return this._tx(() => {
      this.db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(id);
      const info = this.db.prepare('DELETE FROM memory WHERE id = ?').run(id);
      return info.changes > 0;
    });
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
    return this._tx(() => {
      const ids = this.db
        .prepare('SELECT id FROM memory WHERE expires_at IS NOT NULL AND expires_at <= ?')
        .all(ts)
        .map((row) => row.id);

      // 空列表直接返回：既不发 `IN ()` 这种语法错误，也不写无意义的审计噪音。
      if (ids.length === 0) return 0;

      this.db
        .prepare(`DELETE FROM memory_fts WHERE rowid IN (${placeholders(ids.length)})`)
        .run(...ids);
      const info = this.db
        .prepare(`DELETE FROM memory WHERE id IN (${placeholders(ids.length)})`)
        .run(...ids);

      // 审计与删除同一个事务：要么「删了且留痕」，要么都不发生。
      this.audit({
        actor: 'system',
        action: 'purge',
        target: null,
        detail: { deleted: info.changes },
      });

      return info.changes;
    });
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

  /** worldbook_book 的 camelCase → snake_case 列名映射（book CRUD 用）。 */
  static get WORLDBOOK_BOOK_COLUMNS() {
    return {
      id: 'id',
      title: 'title',
      description: 'description',
      enabled: 'enabled',
      priority: 'priority',
      maxEntries: 'max_entries',
      charBudget: 'char_budget',
    };
  }

  _normalizeWorldBookBookRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      title: row.title ?? '',
      description: row.description ?? '',
      enabled: !!row.enabled,
      priority: Number(row.priority) || 0,
      maxEntries: row.max_entries === null || row.max_entries === undefined ? null : Number(row.max_entries),
      charBudget: row.char_budget === null || row.char_budget === undefined ? null : Number(row.char_budget),
      createdAt: row.created_at ?? null,
      updatedAt: row.updated_at ?? null,
    };
  }

  getWorldBookBook(id) {
    const row = this.db.prepare('SELECT * FROM worldbook_book WHERE id = ?').get(String(id));
    return this._normalizeWorldBookBookRow(row);
  }

  listWorldBookBooks({ includeDisabled = true, limit = 200 } = {}) {
    const cap = Math.max(1, Math.min(500, Number(limit) || 200));
    const where = includeDisabled ? '' : 'WHERE enabled = 1';
    return this.db
      .prepare(`SELECT * FROM worldbook_book ${where} ORDER BY priority DESC, updated_at DESC LIMIT ?`)
      .all(cap)
      .map((row) => this._normalizeWorldBookBookRow(row));
  }

  /** 新建/全量更新一本书。主表写入与审计由 service 统一编排。 */
  upsertWorldBookBook(input = {}) {
    const id = String(input.id ?? '').trim();
    if (!id) throw new Error('世界书缺少 id');
    const colMap = Store.WORLDBOOK_BOOK_COLUMNS;
    const ts = this._ts();
    const existing = this.db.prepare('SELECT * FROM worldbook_book WHERE id = ?').get(id);

    const values = {};
    for (const [key, col] of Object.entries(colMap)) {
      if (input[key] === undefined) continue;
      let value = input[key];
      if (col === 'enabled') value = value ? 1 : 0;
      else if (['priority', 'max_entries', 'char_budget'].includes(col)) {
        value = value === null || value === '' ? null : Number(value) || 0;
      } else {
        value = String(value);
      }
      values[col] = value;
    }

    this._tx(() => {
      if (!existing) {
        const cols = Object.keys(values);
        const placeholders = cols.map(() => '?').join(', ');
        this.db
          .prepare(
            `INSERT INTO worldbook_book (${cols.join(', ')}, created_at, updated_at)
             VALUES (${placeholders}, ?, ?)`
          )
          .run(...cols.map((col) => values[col]), ts, ts);
      } else {
        const cols = Object.keys(values);
        const sets = cols.map((col) => `${col} = ?`).join(', ');
        this.db
          .prepare(`UPDATE worldbook_book SET ${sets}, updated_at = ? WHERE id = ?`)
          .run(...cols.map((col) => values[col]), ts, id);
      }
    });

    return this.getWorldBookBook(id);
  }

  /** 删除书：保留条目，只清掉 book_id（不连带销毁内容）。 */
  deleteWorldBookBook(id) {
    const key = String(id);
    return this._tx(() => {
      this.db.prepare('UPDATE worldbook_entry SET book_id = NULL WHERE book_id = ?').run(key);
      const info = this.db.prepare('DELETE FROM worldbook_book WHERE id = ?').run(key);
      return info.changes > 0;
    });
  }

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
