// select.js
// 提示词记忆的【加权选择】。
//
// 背景：统一记忆库是全局的，条数会一直涨。原来「按 updated_at 取最新 N 条」的
// 策略会让重要的老记忆沉底（"搜得到但不会主动想起"）。这里改成按权重选。
//
// 设计原则（重要）：
//   1. 【纯函数】—— 不碰数据库、不取当前时间、没有副作用，方便单测和解释
//   2. 【可解释】—— 每个信号独立成项，能说清"为什么这条被选中"
//   3. 【按 kind 分别选】—— 话题/念头/印象是三种不同的东西，混在一起排序没意义
//   4. 【不删数据】—— 落选只是"不自动进提示词"，条目仍在库里，随时能搜到

/**
 * 指数衰减：age 越大越接近 0，halfLife 时衰减到 0.5。
 * @param {number} ageMs 距今毫秒
 * @param {number} halfLifeMs 半衰期毫秒
 */
function decay(ageMs, halfLifeMs) {
  if (!Number.isFinite(ageMs) || ageMs <= 0) return 1;
  if (!Number.isFinite(halfLifeMs) || halfLifeMs <= 0) return 0;
  return Math.pow(0.5, ageMs / halfLifeMs);
}

/** 取一个条目的"最近一次有意义的时间"。 */
function freshTs(mem) {
  const t = mem.updatedAt ?? mem.updated_at ?? mem.createdAt ?? mem.created_at ?? 0;
  return Number(t) || 0;
}

/**
 * 提及频率的原始计数。
 * - impression：traits 数组长度（同一个人身上攒了几条特征）
 * - 其它：extra.interactionCount / extra.mentionCount，都没有就算 1
 */
function mentionCount(mem) {
  const extra = mem.extra && typeof mem.extra === 'object' ? mem.extra : {};
  const traits = Array.isArray(extra.traits) ? extra.traits.length : 0;
  const inter = Number(extra.interactionCount ?? extra.mentionCount ?? 0) || 0;
  return Math.max(1, traits, inter);
}

const DEFAULT_WEIGHTS = Object.freeze({
  recency: 3.0,     // 时效性
  sources: 2.5,     // 独立来源人数（课题核心度量，给得比频率高）
  frequency: 2.0,   // 提及频率
  sensitivity: 1.5, // 敏感度（机密的不该被挤掉）
  reuse: 1.0,       // 复用度
});

const DEFAULT_HALF_LIFE_DAYS = 30;       // 记忆系统的时效半衰期，别太短（14 天时两个月前的条目直接归零）
const DEFAULT_REUSE_HALF_LIFE_DAYS = 7;

/**
 * 给一批条目打分。返回带 `score` 与 `why`（各信号得分）的新数组，不改原对象。
 *
 * @param {Array} items 已经过权限裁剪的条目（形状同 redactMemory 输出）
 * @param {object} [opts]
 * @param {number} [opts.now] 当前时间（毫秒）
 * @param {object} [opts.weights] 覆盖默认权重
 * @param {number} [opts.halfLifeDays] 时效半衰期（天）
 * @param {number} [opts.reuseHalfLifeDays] 复用半衰期（天）
 */
export function scoreMemories(items, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];

  const now = Number(opts.now) || Date.now();
  const w = { ...DEFAULT_WEIGHTS, ...(opts.weights ?? {}) };
  const halfLifeMs = (Number(opts.halfLifeDays) || DEFAULT_HALF_LIFE_DAYS) * 86400000;
  const reuseHalfLifeMs = (Number(opts.reuseHalfLifeDays) || DEFAULT_REUSE_HALF_LIFE_DAYS) * 86400000;

  // ── 独立来源人数：按 subject 统计不同的 author ──────────────────
  // 同一条记忆若被 3 个人分别说过，subject 相同、author 不同 —— 这比单人说 3 遍更有分量。
  const authorsBySubject = new Map();
  for (const m of list) {
    const subj = String(m?.subject ?? 'self');
    if (!authorsBySubject.has(subj)) authorsBySubject.set(subj, new Set());
    if (m?.author) authorsBySubject.get(subj).add(String(m.author));
  }

  // ── 频率归一化基准 ────────────────────────────────────────────
  let maxMention = 1;
  for (const m of list) maxMention = Math.max(maxMention, mentionCount(m));

  const scored = list.map((mem) => {
    const ts = freshTs(mem);
    const age = ts > 0 ? Math.max(0, now - ts) : halfLifeMs * 10; // 没时间戳＝很旧

    const recency = decay(age, halfLifeMs);

    const subj = String(mem?.subject ?? 'self');
    const sourceCount = authorsBySubject.get(subj)?.size ?? 1;
    // 1 个来源记 0.33，2 个 0.67，3 个及以上满分 —— "至少三个人这么说"才算满
    const sources = Math.min(1, sourceCount / 3);

    const frequency = Math.min(1, mentionCount(mem) / maxMention);

    const sensitivity = Math.min(1, Math.max(0, Number(mem?.sensitivity) || 0) / 3);

    const usedTs = Number(mem?.lastUsedAt ?? mem?.last_used_at ?? 0) || 0;
    const reuse = usedTs > 0 ? decay(Math.max(0, now - usedTs), reuseHalfLifeMs) : 0;

    const score =
      w.recency * recency +
      w.sources * sources +
      w.frequency * frequency +
      w.sensitivity * sensitivity +
      w.reuse * reuse;

    return {
      ...mem,
      score: Math.round(score * 1000) / 1000,
      why: {
        recency: Math.round(recency * 100) / 100,
        sources: sourceCount,
        frequency: Math.round(frequency * 100) / 100,
        sensitivity,
        reuse: Math.round(reuse * 100) / 100,
      },
    };
  });

  // 分数高的在前；同分按时间新的在前，再同按 id 大的在前 —— 保证顺序确定（否则条目会跳）
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ta = freshTs(b) - freshTs(a);
    if (ta !== 0) return ta;
    return (Number(b.id) || 0) - (Number(a.id) || 0);
  });

  return scored;
}

/**
 * 按 kind 分别加权取前 N。返回的仍是【平铺数组】（便于直接喂给上游的形状投影）。
 *
 * @param {Array} items 已裁剪的条目
 * @param {object} [opts]
 * @param {number|object} [opts.perKind] 每个 kind 取几条。给数字表示所有 kind 同一上限；
 *                                       给对象如 { topic: 40, thought: 20, impression: 200 } 可分别指定
 * @param {number} [opts.now]
 */
export function selectForPrompt(items, opts = {}) {
  const perKind = opts.perKind ?? 60;
  const byKind = new Map();

  for (const m of Array.isArray(items) ? items : []) {
    const k = String(m?.kind ?? 'note');
    if (!byKind.has(k)) byKind.set(k, []);
    byKind.get(k).push(m);
  }

  const out = [];
  for (const [kind, group] of byKind) {
    const cap = typeof perKind === 'object' && perKind !== null
      ? Number(perKind[kind] ?? perKind.default ?? 60)
      : Number(perKind);
    const ranked = scoreMemories(group, opts);
    out.push(...ranked.slice(0, Math.max(0, cap)));
  }

  // 平铺后按分数统一排序，便于调用方直接使用
  out.sort((a, b) => b.score - a.score);
  return out;
}
