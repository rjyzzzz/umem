import { readFileSync } from 'node:fs';
import { defaultSensitivity } from './constants.js';

/**
 * 把桥接 social-v2.json 导入统一记忆库。
 *
 * ★ 去重语义必须与 `remember()` 完全一致，否则会出现「迁移重复导入」或「该导的没导」：
 *   - 键是 **(kind, subject, text)**，且只把「`status='active'` 且未过期」视为「已存在」；
 *   - `deleted` 行不算已存在：它不会被 remember() 复活，应允许新建一条；
 *   - `archived` / 已过期行也不算已存在：交给 remember() 按当前重写语义处理
 *     （archived 会重新激活，过期会续期），而不是被旧行挡住。
 *
 * ★ 整个导入在【一个事务】里（`store.transaction()`，可重入，remember() 内部事务会加入）：
 *   中途任意条目失败时，memory / FTS / audit 与计数全部回滚，不会留下「导入了一半」的库；
 *   修复故障后重新导入即可完整成功。
 *
 * 计数含义（每个字段都必须准确）：
 *   - imported    真正写入（created + reactivated + renewed + updated）的条数
 *   - created     新增行数
 *   - reactivated 把 archived 行重新激活的条数
 *   - renewed     把「已过期但仍 active」的行续期的条数
 *   - updated     命中 active 行并更新（正常迁移路径不应出现，仅并发/特殊情况下可能）
 *   - skipped     已有 active **且未过期** 行、跳过的条数
 *   - actualNew   created 的别名，保留旧字段名
 *
 * @param {{store:{transaction:Function, db:object}, remember:Function, now?:Function}} svc
 * @param {string} socialV2Path
 * @returns {{imported:number, created:number, reactivated:number, renewed:number,
 *            updated:number, skipped:number, actualNew:number}}
 */
export function migrateFromSocialV2(svc, socialV2Path) {
  let raw = readFileSync(socialV2Path, 'utf8');
  // ★ 只剥离开头的 UTF-8 BOM（Windows 工具常见）；正文里的正常 Unicode 字符一个不动。
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  const data = JSON.parse(raw);

  // 事务失败会抛出，调用方拿到的是异常而不是「部分成功的计数」。
  return svc.store.transaction(() => importSessions(svc, data));
}

function importSessions(svc, data) {
  // 与 remember() 的去重键一致；★ 只有「active 且未过期」才算已存在。
  //   已过期但仍 active 的记录必须交给 remember() 续期，否则迁移会把它当成"已导入"跳过，
  //   过期数据永远留在库里不可见。
  const now = typeof svc.now === 'function' ? svc.now() : Date.now();
  const existsActive = svc.store.db.prepare(
    "SELECT 1 FROM memory WHERE kind = ? AND subject = ? AND text = ? AND status = 'active' " +
      'AND (expires_at IS NULL OR expires_at > ?) LIMIT 1'
  );

  const counts = {
    imported: 0,
    created: 0,
    reactivated: 0,
    renewed: 0,
    updated: 0,
    skipped: 0,
  };

  const importOne = (input) => {
    svc.remember(input, {
      onOutcome: (outcome) => {
        counts.imported += 1;
        if (outcome === 'created') counts.created += 1;
        else if (outcome === 'reactivated') counts.reactivated += 1;
        else if (outcome === 'renewed') counts.renewed += 1;
        else if (outcome === 'updated') counts.updated += 1;
      },
    });
  };

  const shouldSkip = (kind, subject, text) =>
    Boolean(existsActive.get(kind, subject, text, now));

  // 真实文件形如 { paused, conversations: { '<key>': {...} } }；
  // 测试里用的是平铺形状 { '<key>': {...} }。两种都认。
  const sessions =
    data && typeof data === 'object' && data.conversations && typeof data.conversations === 'object'
      ? data.conversations
      : (data || {});

  for (const [originKey, session] of Object.entries(sessions)) {
    // 只认会话 key，避免把 paused 之类的顶层字段当成会话
    if (!/^(group|private):/.test(originKey)) continue;
    if (!session || typeof session !== 'object') continue;

    const { originKind, author } = parseSessionKey(originKey);
    const sensitivity = defaultSensitivity(originKind);

    // activeTopics[] → topic（subject 固定 'self'）
    for (const t of session.activeTopics || []) {
      const text = t.text || '';
      if (shouldSkip('topic', 'self', text)) {
        counts.skipped++;
        continue;
      }
      importOne({
        kind: 'topic',
        subject: 'self',
        author,
        text,
        sensitivity,
        originKey,
        originKind,
        extra: {
          participants: t.participants,
          pendingQuestion: t.pendingQuestion,
        },
      });
    }

    // pendingThoughts[] → thought（subject 固定 'self'）
    for (const t of session.pendingThoughts || []) {
      const text = t.text || JSON.stringify(t);
      if (shouldSkip('thought', 'self', text)) {
        counts.skipped++;
        continue;
      }
      importOne({
        kind: 'thought',
        subject: 'self',
        author,
        text,
        sensitivity,
        originKey,
        originKind,
        extra: {
          motivation: t.motivation,
          expiresAt: t.expiresAt,
        },
      });
    }

    // memberImpressions{} → impression（subject 是 name:<名字>，不同成员必须各自保留）
    for (const [name, imp] of Object.entries(session.memberImpressions || {})) {
      // 桥接存的形状是 { traits: [ '...', '...' ], interactionCount, lastSeenAt }，
      // 没有 text 字段。直接 JSON.stringify 落库会让 AI 读到一坨转义 JSON，
      // 而且 traits 里的中文进了 FTS 也不好召回 —— 所以优先把 traits 拼成自然文本。
      let text;
      if (typeof imp === 'string') {
        text = imp;
      } else if (imp && typeof imp === 'object') {
        const traits = Array.isArray(imp.traits) ? imp.traits.filter((x) => typeof x === 'string' && x.trim()) : [];
        text = imp.text || imp.note
          || (traits.length > 0 ? traits.join('\n') : null)
          || JSON.stringify(imp);
      } else {
        text = String(imp);
      }

      const subject = `name:${name}`;
      if (shouldSkip('impression', subject, text)) {
        counts.skipped++;
        continue;
      }
      importOne({
        kind: 'impression',
        subject,
        author,
        text,
        sensitivity,
        originKey,
        originKind,
        extra: imp && typeof imp === 'object'
          ? {
              name,
              traits: Array.isArray(imp.traits) ? imp.traits : undefined,
              interactionCount: imp.interactionCount,
              lastSeenAt: imp.lastSeenAt,
            }
          : { name },
      });
    }
  }

  return {
    imported: counts.imported,
    created: counts.created,
    reactivated: counts.reactivated,
    renewed: counts.renewed,
    updated: counts.updated,
    skipped: counts.skipped,
    actualNew: counts.created,
  };
}

function parseSessionKey(key) {
  // 群聊：group:<群号>
  if (key.startsWith('group:')) {
    const id = key.slice('group:'.length);
    return { originKind: 'group', author: `group:${id}` };
  }

  // 私聊：支持 private:<QQ> / qq:<QQ> / 纯数字
  let id = key;
  if (key.startsWith('private:')) id = key.slice('private:'.length);
  else if (key.startsWith('qq:')) id = key.slice('qq:'.length);

  return { originKind: 'private', author: `qq:${id}` };
}
