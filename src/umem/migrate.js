import { readFileSync } from 'node:fs';
import { defaultSensitivity } from './constants.js';

/**
 * 把桥接 social-v2.json 导入统一记忆库。
 * @param {UnifiedMemory} svc
 * @param {string} socialV2Path
 * @returns {{ imported: number, skipped: number }}
 */
export function migrateFromSocialV2(svc, socialV2Path) {
  const raw = readFileSync(socialV2Path, 'utf8');
  const data = JSON.parse(raw);

  const existsStmt = svc.store.db.prepare(
    'SELECT 1 FROM memory WHERE origin_key = ? AND kind = ? AND text = ?'
  );

  let imported = 0;
  let skipped = 0;
  // ★ imported 只统计「真的调了 remember 的次数」，不代表真的新增了行 ——
  //   upsert 语义去重会把重复的合并到已有条目上，这时 imported 会虚高。
  //   实测被这个数字误导过（报 imported:53，实际一条没进）。所以另给一个真实增量。
  const countBefore = svc.store.stats().memories;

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

    // activeTopics[] → topic
    for (const t of session.activeTopics || []) {
      const text = t.text || '';
      if (existsStmt.get(originKey, 'topic', text)) {
        skipped++;
        continue;
      }
      svc.remember({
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
      imported++;
    }

    // pendingThoughts[] → thought
    for (const t of session.pendingThoughts || []) {
      const text = t.text || JSON.stringify(t);
      if (existsStmt.get(originKey, 'thought', text)) {
        skipped++;
        continue;
      }
      svc.remember({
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
      imported++;
    }

    // memberImpressions{} → impression（每人一条）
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

      if (existsStmt.get(originKey, 'impression', text)) {
        skipped++;
        continue;
      }
      svc.remember({
        kind: 'impression',
        subject: `name:${name}`,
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
      imported++;
    }
  }

  const countAfter = svc.store.stats().memories;
  return { imported, skipped, actualNew: countAfter - countBefore };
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
