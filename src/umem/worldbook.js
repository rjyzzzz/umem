// worldbook.js —— 世界书（World Book）匹配器与编排。
//
// 设计稿：D:\dsh\微信桥接\世界书设计稿.md
//   v1（本文件已实现）：单条目判定（字面 / 整词 / 大小写 / 正则 + 主次关键词 +
//     activation_logic + constant）+ 字符预算裁剪 + 渲染。
//   v2（未实现，字段已建表）：递归扩散、互斥组、冷却、作用域（群/人）的诊断视图。
//
// ★★ 为什么本文件是【纯函数】为主、不碰数据库 ★★
//   匹配规则是这套系统里最容易出错、也最该被单测钉死的部分（中文整词、正则编译失败、
//   大小写、主次关键词组合）。所以：
//     - `evaluateEntry` / `resolveEntries` / `formatWorldBook` / `estimateChars`
//       都不 import 数据库，能直接在 `node scripts/test-worldbook.mjs` 里跑；
//     - FTS5 预筛由调用方（service.js）做完，把候选条目数组传进来。
//   这样匹配逻辑的正确性不依赖"服务起着没起着"，也不需要建库。

import { tokenize, hasCJK } from '../memory/tokenize.js';

/** v1 支持的 activation_logic 取值，与 schema.sql 的注释一一对应。 */
export const ACTIVATION_LOGICS = Object.freeze([
  'all_primary',
  'any_primary',
  'any_primary_and_secondary',
  'any',
]);

/** 渲染用的三个中文标签（用户 2026-10-01 拍板，见设计稿 §10.1）。 */
export const TAG_LABELS = Object.freeze({
  世界观: '【设定·世界观】',
  关系: '【设定·关系】',
  其他: '【设定·其他】',
});

/** 默认标签：没有 tags 的条目一律算「其他」。 */
export const DEFAULT_TAG = '其他';

/** 渲染块的包裹标签。设计稿 §10.1：外面仍用 <world_book>…</world_book>。 */
export const BLOCK_OPEN = '<world_book>';
export const BLOCK_CLOSE = '</world_book>';

// ── 字符预算估算（对齐 CA 的 WorldBookTokenBudget.Estimate）──────────────
// 中日韩字符按 1 个字算，ASCII 可打印字符按 4 个算 1 个字。
// 为什么不用 tiktoken 之类：零依赖是本项目的硬约束，而且这里只需要一个
// 「别把提示词撑爆」的量级估计，不需要精确 token 数。
const CJK_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/u;

/**
 * 估算一段文本的「字符预算消耗量」。
 * @param {string} text
 * @returns {number}
 */
export function estimateChars(text) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  let cjk = 0;
  let ascii = 0;
  for (const ch of s) {
    if (CJK_RE.test(ch)) cjk += 1;
    else if (ch.codePointAt(0) < 128) ascii += 1;
    else cjk += 1; // 其它非 ASCII（如韩文、emoji 之外的符号）按 1 个字算，宁多不少
  }
  return cjk + Math.ceil(ascii / 4);
}

// ── 关键词列表解析 ──────────────────────────────────────────────────────
/**
 * 把数据库里的 JSON 数组列解析成字符串数组。
 * 解析失败一律返回空数组 —— 关键词列坏掉不该让整轮解析崩掉。
 * 同时兼容「不是 JSON，而是一段逗号/换行分隔的纯文本」的写法（手工插库时常这么写）。
 * @param {string|Array|null|undefined} raw
 * @returns {string[]}
 */
export function parseKeywordList(raw) {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x ?? '')).map((s) => s.trim()).filter(Boolean);
  }
  if (raw === null || raw === undefined) return [];
  const s = String(raw).trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) {
        return arr.map((x) => String(x ?? '')).map((x) => x.trim()).filter(Boolean);
      }
    } catch {
      /* 落回纯文本切分 */
    }
  }
  return s.split(/[\n,，、]+/).map((x) => x.trim()).filter(Boolean);
}

// ── 关键词匹配（对齐 CA 的 ContainsKeyword(text, keyword, caseSensitive, wholeWord)）──

/** 正则元字符转义：整词模式下关键词是【字面量】，不能当正则用。 */
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 编译「整词」匹配用的正则。
 *
 * ★★ 中文绝不能加词边界 ★★
 *   中文没有空格分词，`\b` 在「阿露」两侧永远不成立（前后都是汉字，都算 \w），
 *   加了就永远不命中 —— 这是设计稿 §4.2 明确点名的坑，也是单测第 2 条要钉死的。
 *   所以：关键词含 CJK → 退回子串匹配；纯 ASCII → 用前后视断言卡词边界。
 *
 * 为什么不用 `\b关键词\b` 而是前后视断言：`\b` 的语义取决于关键词首尾字符是不是 \w，
 * 遇到 "C++" 这种以非 \w 结尾的关键词会静默失配。显式写 `(?<!\w)…(?!\w)` 语义唯一。
 */
function compileWholeWord(keyword, caseSensitive) {
  const flags = caseSensitive ? '' : 'i';
  return new RegExp(`(?<!\\w)${escapeRegExp(keyword)}(?!\\w)`, flags);
}

/**
 * 单关键词是否命中文本。
 * @param {string} text
 * @param {string} keyword
 * @param {{caseSensitive?:boolean, wholeWord?:boolean, regex?:boolean}} [opts]
 * @returns {{ok:boolean, error?:string}} error 仅用于 regex 编译失败
 */
export function matchKeyword(text, keyword, opts = {}) {
  const haystack = typeof text === 'string' ? text : String(text ?? '');
  const needle = typeof keyword === 'string' ? keyword : String(keyword ?? '');
  if (!needle) return { ok: false };

  if (opts.regex) {
    // ★ 正则编译失败【必须报错】，绝不能静默当子串用 ——
    //   否则一个写错的 `[` 会让这条目永远匹配不到任何东西，而日志里什么都不说，
    //   排查时只会看到"这条就是不上"，完全不知道为什么（设计稿 §4.2）。
    try {
      const re = new RegExp(needle, opts.caseSensitive ? '' : 'i');
      return { ok: re.test(haystack) };
    } catch (err) {
      return { ok: false, error: `invalid_regex: ${err?.message ?? err}` };
    }
  }

  const useWhole = opts.wholeWord && !hasCJK(needle);
  if (useWhole) {
    return { ok: compileWholeWord(needle, !!opts.caseSensitive).test(haystack) };
  }
  if (opts.caseSensitive) return { ok: haystack.includes(needle) };
  return { ok: haystack.toLowerCase().includes(needle.toLowerCase()) };
}

/**
 * 统计一组关键词在文本里的命中情况。
 * @returns {{count:number, matched:string[], allMatched:boolean, invalidRegex:string[]}}
 *   count = 命中的【不同关键词】个数（同一条关键词出现多次只算 1，对齐 CA 的语义）
 */
export function countHits(text, keywords, opts = {}) {
  const list = Array.isArray(keywords) ? keywords : [];
  const matched = [];
  const invalidRegex = [];
  for (const kw of list) {
    const r = matchKeyword(text, kw, opts);
    if (r.error) {
      invalidRegex.push(kw);
      continue;
    }
    if (r.ok) matched.push(kw);
  }
  return {
    count: matched.length,
    matched,
    // 空列表不算「全部命中」：否则一条没写关键词的条目会永远被激活。
    allMatched: list.length > 0 && matched.length === list.length,
    invalidRegex,
  };
}

// ── 作用域（v1 只做全局 / 会话白名单 / 会话黑名单）──────────────────────
/**
 * 条目作用域是否允许在当前上下文出现。
 *
 * scope_json 形如 `{global:true}` 或
 *   `{groups:[],sessions:[],speakerIds:[],blockGroups:[],blockSessions:[]}`
 *
 * v1 规则：
 *   - 空 scope 或 global:true → 允许（这是绝大多数条目的形态）
 *   - originKey 命中 blockSessions → 拒绝（黑名单优先）
 *   - sessions 非空且 originKey 不在其中 → 拒绝（白名单）
 *   - groups / speakerIds：v2 才做（群维度与"在场角色"维度需要更多上下文），
 *     现在给了也【不生效】，但不报错 —— 免得建条目的人以为自己配上了。
 *
 * @param {object} scope 已 JSON.parse 的 scope 对象
 * @param {{originKey?:string, groupId?:string, speakerIds?:string[]}} ctx
 */
export function scopeAllows(scope, ctx = {}) {
  const sc = scope && typeof scope === 'object' ? scope : {};
  const originKey = String(ctx.originKey ?? '');

  const blockList = Array.isArray(sc.blockSessions) ? sc.blockSessions.map(String) : [];
  if (originKey && blockList.includes(originKey)) return false;

  const sessionList = Array.isArray(sc.sessions) ? sc.sessions.map(String).filter(Boolean) : [];
  if (sessionList.length > 0 && !sessionList.includes(originKey)) return false;

  return true;
}

// ── 单条目判定（设计稿 §4.2）────────────────────────────────────────────
/**
 * @param {object} entry  归一化后的条目对象
 * @param {string} scanText 扫描上下文（最近消息 + 身份标注 + 在场角色 + 记忆摘要 + 状态块）
 * @param {object} [ctx]  {originKey}
 * @returns {{ok:boolean, reason:string, score:number, via?:string, matched?:string[]}}
 *   reason 取值：ok | disabled | scope | no_keywords | no_match | low_score | invalid_regex
 */
export function evaluateEntry(entry, scanText, ctx = {}) {
  if (!entry) return { ok: false, reason: 'disabled', score: 0 };
  if (!entry.enabled) return { ok: false, reason: 'disabled', score: 0 };
  if (!scopeAllows(entry.scope, ctx)) return { ok: false, reason: 'scope', score: 0 };
  if (entry.constant) return { ok: true, reason: 'ok', score: 0, via: 'constant', matched: [] };

  const primary = parseKeywordList(entry.primaryKeywords);
  const secondary = parseKeywordList(entry.secondaryKeywords);

  // 正则模式下有一条编译不过 → 整条跳过（不静默降级成子串）。
  if (entry.regex) {
    for (const kw of [...primary, ...secondary]) {
      const probe = matchKeyword('', kw, { regex: true, caseSensitive: entry.caseSensitive });
      if (probe.error) return { ok: false, reason: 'invalid_regex', score: 0, error: probe.error };
    }
  }

  const opts = {
    caseSensitive: !!entry.caseSensitive,
    wholeWord: !!entry.wholeWord,
    regex: !!entry.regex,
  };
  const p = countHits(scanText, primary, opts);
  const s = countHits(scanText, secondary, opts);

  if (p.invalidRegex.length || s.invalidRegex.length) {
    return { ok: false, reason: 'invalid_regex', score: 0, error: `invalid_regex: ${[...p.invalidRegex, ...s.invalidRegex].join(', ')}` };
  }

  // 主关键词为空时，「all_primary」「any_primary」「any_primary_and_secondary」都无意义：
  // 前两个会变成"白送"（空集全匹配），第三个永远不成立。与其让语义含糊，不如明确判不命中。
  const logic = ACTIVATION_LOGICS.includes(entry.activationLogic) ? entry.activationLogic : 'all_primary';
  if (primary.length === 0 && logic !== 'any') {
    if (secondary.length === 0) return { ok: false, reason: 'no_keywords', score: 0 };
    if (logic === 'any_primary_and_secondary') return { ok: false, reason: 'no_keywords', score: 0 };
    // all_primary / any_primary 且只有次关键词：按 no_keywords 处理（见上）
    return { ok: false, reason: 'no_keywords', score: 0 };
  }

  const ok = {
    all_primary: p.allMatched,
    any_primary: p.count > 0,
    any_primary_and_secondary: p.count > 0 && s.count > 0,
    any: p.count > 0 || s.count > 0,
  }[logic];

  if (!ok) return { ok: false, reason: 'no_match', score: 0 };

  const score = p.count * 2 + s.count;
  const minScore = Number(entry.minActivationScore) || 0;
  if (score < minScore) return { ok: false, reason: 'low_score', score };

  return { ok: true, reason: 'ok', score, via: 'keyword', matched: [...p.matched, ...s.matched] };
}

// ── 预算裁剪（设计稿 §4.3 第 ⑤ 步）──────────────────────────────────────

/**
 * 先按条数上限、再按字符预算裁剪。超出的条目记 dropReason='budget'。
 * @param {Array<{entry:object, score:number}>} activated 已按优先级排序
 * @param {{maxActivatedEntries?:number, totalCharBudget?:number}} options
 * @returns {{kept:Array, dropped:Array<{entry:object, score:number, dropReason:string}>}}
 */
export function trimByBudget(activated, options = {}) {
  const list = Array.isArray(activated) ? activated : [];
  const maxEntries = Number(options.maxActivatedEntries);
  const maxChars = Number(options.totalCharBudget);

  const kept = [];
  const dropped = [];
  let usedChars = 0;
  const bookStats = new Map(); // bookId -> { count, chars }

  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (Number.isFinite(maxEntries) && maxEntries > 0 && kept.length >= maxEntries) {
      dropped.push({ ...item, dropReason: 'budget' });
      continue;
    }
    // 每条自身的 char_budget 也算一道闸（设计稿字段里有；v1 生效）
    const ownBudget = Number(item?.entry?.charBudget);
    const contentChars = estimateChars(item?.entry?.content ?? '');
    if (Number.isFinite(ownBudget) && ownBudget > 0 && contentChars > ownBudget) {
      dropped.push({ ...item, dropReason: 'char_budget' });
      continue;
    }

    // 书级预算（P7/T5-4）：max_entries 与 char_budget 都按 book_id 分组累计。
    const bookId = item?.entry?.bookId == null ? null : String(item.entry.bookId);
    const bookBudget = bookId && options.bookBudgets ? options.bookBudgets.get(bookId) : null;
    const stats = bookId ? (bookStats.get(bookId) ?? { count: 0, chars: 0 }) : null;
    if (bookBudget) {
      const bookMaxEntries = Number(bookBudget.maxEntries);
      const bookMaxChars = Number(bookBudget.charBudget);
      if (Number.isFinite(bookMaxEntries) && bookMaxEntries > 0 && stats.count >= bookMaxEntries) {
        dropped.push({ ...item, dropReason: 'book_max_entries' });
        continue;
      }
      if (Number.isFinite(bookMaxChars) && bookMaxChars > 0 && stats.chars + contentChars > bookMaxChars) {
        dropped.push({ ...item, dropReason: 'book_char_budget' });
        continue;
      }
    }

    if (Number.isFinite(maxChars) && maxChars > 0 && usedChars + contentChars > maxChars) {
      dropped.push({ ...item, dropReason: 'budget' });
      continue;
    }
    usedChars += contentChars;
    if (stats) {
      stats.count += 1;
      stats.chars += contentChars;
      bookStats.set(bookId, stats);
    }
    kept.push(item);
  }

  return { kept, dropped, usedChars };
}

// ── 渲染（设计稿 §4.4 + §10.1）──────────────────────────────────────────
/** 把条目的 tags 归一成三个中文标签之一（未知/为空 → 其他）。 */
export function labelForEntry(entry) {
  const tags = parseKeywordList(entry?.tags);
  const first = tags[0];
  if (!first) return TAG_LABELS[DEFAULT_TAG];
  // 兼容「世界观」和「【设定·世界观】」两种写法
  const bare = first.replace(/^【\s*设定\s*[·.・]\s*/, '').replace(/】$/, '').trim();
  return TAG_LABELS[bare] ?? TAG_LABELS[DEFAULT_TAG];
}

/**
 * 渲染整个 <world_book> 块。空数组 → 返回空串（**不产生空标签**）。
 * @param {Array<{entry:object}>} items
 * @returns {string}
 */
export function formatWorldBook(items) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return '';

  // 按三个标签的固定顺序分组（世界观 → 关系 → 其他），组内保持传入顺序
  // （传入前已按 priority / sort_order / score 排好）。
  const order = [TAG_LABELS['世界观'], TAG_LABELS['关系'], TAG_LABELS['其他']];
  const groups = new Map(order.map((label) => [label, []]));
  for (const item of list) {
    const label = labelForEntry(item?.entry);
    (groups.get(label) ?? groups.get(TAG_LABELS[DEFAULT_TAG])).push(item);
  }

  const lines = [BLOCK_OPEN];
  for (const label of order) {
    const members = groups.get(label);
    if (!members || members.length === 0) continue;
    lines.push(label);
    for (const m of members) {
      const content = String(m?.entry?.content ?? '').trim();
      if (content) lines.push(content);
    }
  }
  lines.push(BLOCK_CLOSE);
  // 空内容不会走到这里（list 非空且每条 content 有值），但万一全空就返回空串
  return lines.length > 2 ? lines.join('\n') : '';
}

// ── 完整编排（设计稿 §4.3；v1 不含递归 / 互斥组 / 冷却）────────────────
/**
 * @param {object} p
 * @param {Array<object>} p.entries  候选条目（调用方已用 FTS5 预筛过；constant 条目必须包含在内）
 * @param {string} p.scanText
 * @param {string} [p.originKey]
 * @param {object} [p.options] {maxActivatedEntries, totalCharBudget, ftsPrefilterLimit}
 * @returns {{ok:boolean, text:string, activated:Array, dropped:Array, chars:number, usedChars:number}}
 */
export function resolveEntries({ entries, scanText, originKey, options = {} } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const text = typeof scanText === 'string' ? scanText : String(scanText ?? '');
  const ctx = { originKey: originKey ? String(originKey) : '' };

  const activated = [];
  const dropped = [];

  for (const entry of list) {
    const r = evaluateEntry(entry, text, ctx);
    if (r.ok) {
      activated.push({ entry, score: r.score, via: r.via, matched: r.matched ?? [] });
    } else {
      dropped.push({ entry, score: 0, dropReason: r.reason, error: r.error });
    }
  }

  // 去重 + 排序（设计稿 §4.3 第 ③ 步；v1 没有递归，去重只为挡住同一 id 传两次）
  const seen = new Set();
  const deduped = [];
  for (const item of activated) {
    const id = String(item.entry?.id ?? '');
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    deduped.push(item);
  }
  deduped.sort((a, b) => {
    const pa = Number(a.entry?.priority) || 0;
    const pb = Number(b.entry?.priority) || 0;
    if (pa !== pb) return pb - pa;
    const sa = Number(a.entry?.sortOrder) || 0;
    const sb = Number(b.entry?.sortOrder) || 0;
    if (sa !== sb) return sa - sb;
    return (Number(b.score) || 0) - (Number(a.score) || 0);
  });

  const { kept, dropped: budgetDropped, usedChars } = trimByBudget(deduped, options);
  dropped.push(...budgetDropped);

  const blockText = formatWorldBook(kept);
  return {
    ok: true,
    text: blockText,
    // formatWorldBook 对空数组返回空串；这里显式留空块语义一致
    activated: kept,
    dropped,
    chars: blockText.length,
    usedChars,
  };
}

/**
 * 从扫描文本生成 FTS5 预筛查询串（OR 语义）。
 *
 * ★ 为什么用 OR 而不是 AND：预筛只是"别全表扫"的第一道粗筛，精确判定交给
 *   evaluateEntry。用 AND 会把「activation_logic=any / any_primary」这类条目
 *   全部漏掉（它只需要命中一个关键词）。
 */
export function buildFtsQuery(scanText) {
  const tokens = tokenize(String(scanText ?? ''));
  if (!tokens) return '';
  const uniq = [...new Set(tokens.split(' ').filter(Boolean))];
  return uniq.join(' OR ');
}

/**
 * 条目里参与 FTS 索引的文本（标题 + 两类关键词 + 正文开头）。
 *
 * ★ 字段名【两种都收】：store.upsertWorldBookEntry 是拿**数据库原始行**
 *   （snake_case：primary_keywords）来调这里的，而 resolve 路径上拿到的是
 *   normalizeEntryRow 之后的驼峰对象。只认驼峰会造成一个很隐蔽的后果 ——
 *   索引里【只有标题、没有关键词】，于是关键词预筛永远召回不到这条目，
 *   只有"标题里恰好也出现扫描文本的词"才碰巧命中（实测踩到：
 *   关键词 ["白子","シロコ"] 的条目，FTS tokens 只有标题的 bigram）。
 */
export function indexTextForEntry(entry) {
  const title = String(entry?.title ?? '');
  const keywords = [
    ...parseKeywordList(entry?.primaryKeywords ?? entry?.primary_keywords),
    ...parseKeywordList(entry?.secondaryKeywords ?? entry?.secondary_keywords),
  ];
  // 正文【不进索引】：正文往往很长，把它的 bigram 塞进去会让预筛召回爆炸
  // （任何一条含"老师"的设定都会因为正文里出现某个常见 bigram 而被捞出来）。
  // v2 的递归扩散会用正文单独做一次预筛，那时再单独处理。
  return [title, ...keywords].join('\n');
}

/** 把一行 worldbook_entry 的 snake_case 转成归一化的驼峰对象。 */
export function normalizeEntryRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    bookId: row.book_id ?? null,
    title: row.title ?? '',
    enabled: !!row.enabled,
    content: row.content ?? '',
    primaryKeywords: row.primary_keywords ?? '[]',
    secondaryKeywords: row.secondary_keywords ?? '[]',
    activationLogic: row.activation_logic ?? 'all_primary',
    constant: !!row.constant,
    recursive: !!row.recursive,
    maxRecursiveDepth: Number(row.max_recursive_depth) || 0,
    caseSensitive: !!row.case_sensitive,
    wholeWord: !!row.whole_word,
    regex: !!row.regex,
    exclusiveGroup: row.exclusive_group ?? null,
    allowMultipleInGroup: !!row.allow_multiple_in_group,
    priority: Number(row.priority) || 0,
    sortOrder: Number(row.sort_order) || 0,
    charBudget: row.char_budget === null || row.char_budget === undefined ? null : Number(row.char_budget),
    cooldownTurns: Number(row.cooldown_turns) || 0,
    minActivationScore: Number(row.min_activation_score) || 0,
    scope: safeJson(row.scope_json, {}),
    tags: row.tags ?? '[]',
    notes: row.notes ?? '',
    source: row.source ?? 'manual',
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
  };
}

function safeJson(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'object') return raw;
  try {
    const v = JSON.parse(String(raw));
    return v ?? fallback;
  } catch {
    return fallback;
  }
}
