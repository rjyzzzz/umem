/**
 * 从全部消息里挑出「可能含对目标人物评价」的窗口。
 *
 * 判定逻辑按「命中任一即候选、最后合并重叠窗口」的原则实现。
 * 这样可以在召回率与送给 LLM 的冗余度之间取得平衡：
 * 宁可多召回几个窗口，也不漏掉群里有人说用户的情况。
 */

/**
 * @typedef {import('./segment.js').Message} Message
 */

const EVALUATION_CLUES = [
  /你这人/i,
  /你这个人/i,
  /你总是/i,
  /你从来/i,
  /你也太/i,
  /你太/i,
  /他这人/i,
  /他这个人/i,
  /他总是/i,
  /他从来/i,
  /他也太/i,
  /他太/i,
  /她这人/i,
  /她这个人/i,
  /她总是/i,
  /她从来/i,
  /她也太/i,
  /她太/i,
];

const QUOTE_REPLY_RE = /(?:^|\s)(?:回复|→|↳)(?:\s|$)/;

function normalizeNames(names) {
  return names
    .map((n) => String(n).trim().toLowerCase())
    .filter(Boolean);
}

function mentionsSelf(text, normalizedSelfNames) {
  if (!text || !normalizedSelfNames.length) return false;
  const lower = text.toLowerCase();
  return normalizedSelfNames.some((name) => lower.includes(name));
}

function hasEvaluationClue(text) {
  if (!text) return false;
  return EVALUATION_CLUES.some((re) => re.test(text));
}

function isQuoteOrReply(text) {
  if (!text) return false;
  return QUOTE_REPLY_RE.test(text);
}

/**
 * 判断整段对话是否为 1v1 私聊。
 *
 * 条件：
 * 1. role 非 unknown 的不同 speaker 恰好 2 个；
 * 2. 其中必须有一个 role 为 self。
 *
 * 只在全局计算一次，避免每个消息都重复遍历。
 */
function isOneOnOneDialogue(messages) {
  const speakers = new Set();
  let hasSelf = false;

  for (const m of messages) {
    if (m.role === 'self' || m.role === 'other') {
      if (m.speaker) speakers.add(m.speaker);
      if (m.role === 'self') hasSelf = true;
    }
  }

  return speakers.size === 2 && hasSelf;
}

/**
 * 从消息列表中选出可能包含印象的窗口。
 *
 * @param {Message[]} messages
 * @param {object} opts
 * @param {string[]} opts.selfNames
 * @param {number} opts.contextBefore 每个候选前带几条上下文，默认 2
 * @param {number} opts.contextAfter  每个候选后带几条上下文，默认 1
 * @param {number} opts.maxWindow ★ 单个窗口最多包含多少条消息，默认 20。
 *   实测问题：候选密集时（如 1v1 私聊里对方每条都算候选），重叠合并会把整段对话
 *   并成**一个巨大窗口**，真实长聊天会撑爆 LLM 上下文。所以要分片。
 * @returns {Array<{ messages: Message[], reason: string }>}
 */
export function selectCandidates(
  messages,
  { selfNames = [], contextBefore = 2, contextAfter = 1, maxWindow = 20 } = {},
) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return [];
  }

  const winCap = Number.isFinite(Number(maxWindow)) && Number(maxWindow) > 1
    ? Math.floor(Number(maxWindow))
    : 20;

  const normalizedSelf = normalizeNames(selfNames);
  const oneOnOne = isOneOnOneDialogue(messages);

  // 先把每个命中规则的索引展开成窗口，并记录命中原因。
  const rawWindows = [];

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const reasons = new Set();

    if (m.role === 'other' && oneOnOne) {
      reasons.add('1v1_other');
    }

    if (mentionsSelf(m.text, normalizedSelf)) {
      reasons.add('mentions_self');
    }

    if (hasEvaluationClue(m.text)) {
      reasons.add('evaluation_clue');
    }

    if (isQuoteOrReply(m.text)) {
      reasons.add('quote_reply');
    }

    if (reasons.size > 0) {
      const start = Math.max(0, i - Math.max(0, contextBefore));
      const end = Math.min(messages.length - 1, i + Math.max(0, contextAfter));
      rawWindows.push({
        start,
        end,
        reasons: Array.from(reasons),
        center: i,
      });
    }
  }

  if (rawWindows.length === 0) {
    return [];
  }

  // 按窗口起点排序，方便合并重叠窗口。
  rawWindows.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged = [];

  for (const w of rawWindows) {
    const last = merged[merged.length - 1];

    // 重叠才合并；相邻但不重叠的窗口保留独立，符合契约去重要求。
    if (last && w.start <= last.end) {
      last.end = Math.max(last.end, w.end);
      for (const r of w.reasons) {
        last.reasons.add(r);
      }
    } else {
      merged.push({
        start: w.start,
        end: w.end,
        reasons: new Set(w.reasons),
      });
    }
  }

  // 生成最终结果：窗口消息按 index 升序、不重复；原因合并后用分号连接。
  // ★ 超出 winCap 的窗口按顺序切片，避免单个窗口过大撑爆 LLM 上下文。
  const out = [];
  for (const { start, end, reasons } of merged) {
    const reason = Array.from(reasons).join('; ');
    for (let s = start; s <= end; s += winCap) {
      const e = Math.min(end, s + winCap - 1);
      out.push({
        messages: messages.slice(s, e + 1),
        reason,
      });
    }
  }
  return out;
}
