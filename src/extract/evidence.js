/**
 * 校验并（尽力）修复 evidence，使其成为 rawText 的逐字子串。
 *
 * 这是印象抽取管线的核心安全机制：无论 LLM 给出什么，都必须能
 * 对应回原文里的真实片段，否则宁可拒绝也不入库。
 *
 * @param {string} evidence LLM 给出的证据
 * @param {string} rawText  候选窗口的全部原文
 * @returns {{ok:true, evidence:string, repaired:boolean} | {ok:false, reason:string, bestScore?:number}}
 */
export function verifyEvidence(evidence, rawText) {
  // 1. 基本合法性检查
  if (typeof evidence !== 'string' || evidence.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  if (evidence.trim().length < 4) {
    return { ok: false, reason: 'too-short' };
  }

  // 2. 精确匹配：最理想情况
  if (rawText.includes(evidence)) {
    return { ok: true, evidence, repaired: false };
  }

  // 3. 空白归一化匹配：LLM 常把换行/多空格改成单空格，或直接把换行删掉
  {
    const hit = matchNormalized(rawText, evidence);
    if (hit !== null) {
      return { ok: true, evidence: hit, repaired: true };
    }
  }

  // 4. 去引号/标点边缘：LLM 输出可能把片段包在引号或省略号里
  const punctuationRe = /^[\p{Punctuation}\s]+|[\p{Punctuation}\s]+$/gu;
  const trimmed = evidence.replace(punctuationRe, '');

  // 去掉标点后如果太短，直接拒绝
  if (trimmed.length < 4) {
    return { ok: false, reason: 'too-short' };
  }

  if (trimmed !== evidence) {
    if (rawText.includes(trimmed)) {
      return { ok: true, evidence: trimmed, repaired: true };
    }
    const hit = matchNormalized(rawText, trimmed);
    if (hit !== null) {
      return { ok: true, evidence: hit, repaired: true };
    }
  }

  // 5. 窗口模糊匹配：允许 LLM 改写/漏几个字
  const rawChars = toCodePoints(rawText);
  const evidChars = toCodePoints(trimmed);
  const L = evidChars.length;

  if (L > 0 && rawChars.length >= L) {
    const evidBigrams = getBigrams(evidChars);
    let bestScore = 0;
    let bestStart = -1;

    // 以 evidence 长度 L 为窗口在 rawText 上滑动
    for (let i = 0; i <= rawChars.length - L; i++) {
      const window = rawChars.slice(i, i + L);
      const score = bigramOverlapScore(evidBigrams, getBigrams(window));

      if (score > bestScore) {
        bestScore = score;
        bestStart = i;
      }

      // 已经找到几乎完全一样的窗口，没必要继续
      if (bestScore >= 0.999) {
        break;
      }
    }

    if (bestScore >= 0.8 && bestStart !== -1) {
      const repaired = rawChars.slice(bestStart, bestStart + L).join('');
      // ★ fuzzy=true：这是「按相似度猜出来的原文片段」，不是 LLM 逐字复制的。
      //   生产路径必须把它当作待确认，不能自动落库（否则改写内容会被洗成原文证据）。
      return {
        ok: true,
        evidence: repaired,
        repaired: true,
        fuzzy: true,
        score: Number(bestScore.toFixed(4)),
      };
    }

    return {
      ok: false,
      reason: 'no-match',
      bestScore: Number(bestScore.toFixed(4)),
    };
  }

  return { ok: false, reason: 'no-match', bestScore: 0 };
}

/**
 * ★ 归一化匹配器：按「由严到宽」两种空白处理各试一次，返回原文真实切片。
 *
 * 为什么需要两种：
 *   LLM 复制证据时对换行的两种典型失真 ——
 *   ① 把换行/多空格**替换**成一个空格 ⇒ 折叠模式（collapse）可修
 *   ② 把换行**直接删掉**、两字粘连（原文 `这\n人` → 证据 `这人`）
 *      ⇒ 折叠模式修不了（会算成 `这 人` vs `这人`），必须用**删除模式**（stripAll）
 *
 * 实测：不加删除模式时，第 ② 类证据会被误判 no-match（bestScore 仅 0.78）。
 *
 * @returns {string|null} 原文中的真实切片；都不匹配返回 null
 */
function matchNormalized(rawText, needle) {
  for (const stripAll of [false, true]) {
    const rawNorm = normalizeWithMap(rawText, stripAll);
    const needleNorm = normalizeWithMap(needle, stripAll);
    if (!needleNorm.text) continue;
    const idx = rawNorm.text.indexOf(needleNorm.text);
    if (idx === -1) continue;
    const start = rawNorm.map[idx];
    const end = rawNorm.map[idx + needleNorm.text.length - 1] + 1;
    return rawText.slice(start, end);
  }
  return null;
}

/**
 * 把连续空白折叠成单个空格，并保留每个归一化字符在原始串中的起始下标。
 *
 * 用 codePointAt 遍历，确保遇到 emoji 等四字节字符时，
 * 切出来的 slice 下标仍与原始 JavaScript 字符串对齐。
 *
 * @param {string} str
 * @param {boolean} [stripAll] true 时**完全删除**所有空白字符（而非折叠成单空格）
 */
function normalizeWithMap(str, stripAll = false) {
  let text = '';
  const map = [];

  for (let i = 0; i < str.length; ) {
    const cp = str.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const step = ch.length;

    if (/\s/u.test(ch)) {
      if (!stripAll && (text.length === 0 || text[text.length - 1] !== ' ')) {
        text += ' ';
        map.push(i);
      }
      // stripAll：什么都不加，等价于把该空白删掉
    } else {
      text += ch;
      map.push(i);
    }

    i += step;
  }

  return { text, map };
}

/**
 * 按 Unicode 码点拆字符串，避免把 surrogate pair 拆成两半。
 */
function toCodePoints(str) {
  const out = [];
  for (let i = 0; i < str.length; ) {
    const cp = str.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    out.push(ch);
    i += ch.length;
  }
  return out;
}

/**
 * 生成字符 bigram 数组。
 */
function getBigrams(chars) {
  const bigrams = [];
  for (let i = 0; i < chars.length - 1; i++) {
    bigrams.push(chars[i] + chars[i + 1]);
  }
  return bigrams;
}

/**
 * 用 Dice 系数衡量两个 bigram 集合的重合率。
 *
 * 选用 Dice 而不是简单 Jaccard，是因为它在等长窗口下对
 * 少量字符差异更稳定，符合 score >= 0.8 的修复阈值要求。
 */
function bigramOverlapScore(a, b) {
  if (a.length === 0 || b.length === 0) {
    return 0;
  }

  const count = new Map();
  for (const x of a) {
    count.set(x, (count.get(x) || 0) + 1);
  }

  let inter = 0;
  for (const x of b) {
    const c = count.get(x);
    if (c) {
      inter++;
      count.set(x, c - 1);
    }
  }

  return (2 * inter) / (a.length + b.length);
}
