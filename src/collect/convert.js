/**
 * JSONL 记录 → extract 管线的 Message[]（按会话分组）
 *
 * 设计要点：
 * 1. 严格对齐 ../extract/segment.js 的 Message 结构，使下游无需转换即可直接抽取。
 * 2. raw 字段固定为 `${senderName} ${timeText}\n${text}`，与 segment.js 的导出格式一致，
 *    保证 evidence 溯源时直接命中 text。
 * 3. 时间格式化使用 Date 本地时区方法，避免 toLocaleString 受系统语言影响。
 * 4. 按 ts 升序、按 peer 分组；支持 peer 过滤。
 */

/**
 * @typedef {object} Message
 * @property {number} index
 * @property {string} speaker
 * @property {'self'|'other'|'unknown'} role
 * @property {string} time
 * @property {string} text
 * @property {string} raw
 */

/**
 * 把 epoch ms 格式化为 YYYY-MM-DD HH:MM:SS（本地时区）。
 * @param {number} ts
 * @returns {string}
 */
function formatTimestamp(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  const YYYY = d.getFullYear();
  const MM = pad(d.getMonth() + 1);
  const DD = pad(d.getDate());
  const HH = pad(d.getHours());
  const mm = pad(d.getMinutes());
  const ss = pad(d.getSeconds());
  return `${YYYY}-${MM}-${DD} ${HH}:${mm}:${ss}`;
}

/**
 * 由 peer 推断 context。
 * @param {string} peer
 * @returns {'group'|'private_chat'|'unknown'}
 */
function inferContext(peer) {
  if (typeof peer !== 'string') return 'unknown';
  if (peer.startsWith('group:')) return 'group';
  if (peer.startsWith('private:')) return 'private_chat';
  return 'unknown';
}

/**
 * JSONL 记录 → extract 管线的 Message[]（按会话分组）。
 *
 * @param {object[]} records
 * @param {object} opts
 * @param {string} [opts.peer]  只要这个会话的记录
 * @param {string} [opts.selfName] 机器人自己的显示名（备用判定 role='self'）
 * @returns {Array<{ messages: Message[], sourcePeer: string, context: string }>}
 */
export function recordsToMessages(records, { peer, selfName } = {}) {
  if (!Array.isArray(records)) {
    return [];
  }

  // 先按指定 peer 过滤，再按 ts 升序排序；跳过无有效 ts 的记录防止 NaN。
  let filtered = records.filter((r) => r && typeof r.ts === 'number' && !Number.isNaN(r.ts));
  if (peer) {
    filtered = filtered.filter((r) => r.peer === peer);
  }
  filtered.sort((a, b) => a.ts - b.ts);

  // 按 peer 分组；Map 保持首次出现的顺序（已按 ts 升序）。
  const groups = new Map();
  for (const r of filtered) {
    if (!groups.has(r.peer)) {
      groups.set(r.peer, []);
    }
    groups.get(r.peer).push(r);
  }

  const result = [];
  for (const [sourcePeer, recs] of groups) {
    const messages = recs.map((r, idx) => {
      const senderName = r.senderName ?? '';
      const timeText = formatTimestamp(r.ts);
      const text = r.text ?? '';

      // record.self 为主；若上游未设置 self，再用 selfName 兜底。
      const isSelf =
        r.self === true || (selfName && senderName === selfName);
      const role = isSelf ? 'self' : 'other';

      // raw 必须包含 text，作为 evidence 溯源底本。
      const raw = `${senderName} ${timeText}\n${text}`;

      return {
        index: idx,
        speaker: senderName,
        role,
        time: timeText,
        text,
        raw,
      };
    });

    result.push({
      messages,
      sourcePeer,
      context: inferContext(sourcePeer),
    });
  }

  return result;
}
