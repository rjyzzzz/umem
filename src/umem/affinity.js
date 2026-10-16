// affinity.js
// 好感度规则：**纯函数**，无数据库、无 IO、无副作用。
//
// ★★★ 这是【安全边界】，与 acl.js / select.js 同级 ★★★
//
//   1. 好感度的上限由「被评价者的角色」决定，而角色【只能从 umem 的 person 表读】。
//      绝不允许由 AI 传参指定 —— 否则 AI 只要自称对方是管理员，
//      就能把普通人的好感度刷到 80 以上。这和 `as` 不能由 AI 填是同一条铁律：
//      涉及权限的输入一律服务端判定。
//
//   2. AI 给出的 delta 只是【提案】。单次幅度、24 小时额度、角色上限
//      全部在这里夹紧，且夹紧顺序固定（先幅度 → 再额度 → 最后上限）。
//      顺序不能换：先夹上限会让「额度」把已经到顶的值算成有效变动，额度被白白吃掉。
//
//   3. 本文件不 import 任何东西，能单独跑测试。

/** 好感度取值区间。 */
export const AFFINITY_MIN = 0;
export const AFFINITY_MAX = 100;

/**
 * 初始值：中性。
 * 用户拍板「普通用户最高 80，80~100 只对管理员开放」，所以 50 这个起点
 * 让新会话既不冷淡也不谄媚，而且离普通人的天花板（80）还有充足空间。
 */
export const AFFINITY_DEFAULT = 50;

/** 普通人的上限。80~100 这一段【只对管理员账号开放】（用户拍板）。 */
export const AFFINITY_CAP_MEMBER = 80;

/** 管理员（owner）的上限。 */
export const AFFINITY_CAP_OWNER = 100;

/** 单次提案的默认幅度上限。可按会话/全局在 config.json 里调。 */
export const AFFINITY_MAX_DELTA = 5;

/**
 * 同一 (会话, 人) 在【滚动 24 小时】内的累计变化额度，口径是 Σ|applied|。
 *
 * 为什么用滚动 24h 而不是「自然日」：自然日会被「等到 0 点再刷一轮」绕过，
 * 而且跨零点的对话要人为切两段，解释起来更绕。
 * 为什么两个方向都算：单向上限只挡得住「刷高」，挡不住「一天之内把谁踩到底」。
 *
 * ★ 注意：这个额度【不限制管理员手动设定】（那条路走 absolute，见下）。
 */
export const AFFINITY_DAILY_CAP = 15;

/**
 * 档位表。从高到低排列，affinityBand 取第一个命中的。
 * 普通人的上限是 80，所以对普通人来说「亲密」这一档实际不可达 —— 这是有意的。
 */
export const AFFINITY_BANDS = Object.freeze([
  { min: 80, max: 100, name: '亲密' },
  { min: 60, max: 79, name: '好友' },
  { min: 40, max: 59, name: '熟' },
  { min: 20, max: 39, name: '认识' },
  { min: 0, max: 19, name: '陌生' },
]);

/** source：谁发起的这次变更。 */
export const AFFINITY_SOURCES = Object.freeze(['ai', 'owner', 'system']);

/**
 * 角色 → 好感度上限。
 *
 * ★ 未知/缺失角色一律按【普通人 80】处理，绝不 fail-open 到 100。
 *   这和 acl.js 里「库里没有的人按 stranger(0)」是同一个取向。
 */
export function capForRole(role) {
  return role === 'owner' ? AFFINITY_CAP_OWNER : AFFINITY_CAP_MEMBER;
}

/** 把任意输入压成合法的 0..100 整数；无法解析时返回初始值（中性），而不是 0。 */
export function clampAffinity(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return AFFINITY_DEFAULT;
  return Math.min(AFFINITY_MAX, Math.max(AFFINITY_MIN, Math.trunc(n)));
}

/** 数值 → 档位名。 */
export function affinityBand(value) {
  const v = clampAffinity(value);
  for (const band of AFFINITY_BANDS) {
    if (v >= band.min && v <= band.max) return band.name;
  }
  return '陌生';
}

/** 把单次幅度夹到 [-maxDelta, +maxDelta]。非数字当 0（不动），绝不放大。 */
export function clampDelta(delta, maxDelta = AFFINITY_MAX_DELTA) {
  const n = Number(delta);
  if (!Number.isFinite(n)) return 0;
  const rawCap = Number(maxDelta);
  const cap = Number.isFinite(rawCap) && rawCap >= 0 ? Math.trunc(rawCap) : AFFINITY_MAX_DELTA;
  return Math.min(cap, Math.max(-cap, Math.trunc(n)));
}

/**
 * 好感度变更决策 —— 全系统【唯一】的夹紧实现。
 *
 * 桥接侧的限幅只是「入口处的礼貌」，真正说了算的是这里：
 * 任何写库路径都必须经过本函数，测试也直接打这个函数。
 *
 * 夹紧顺序（不可交换）：单次幅度 → 24h 额度 → 角色上限 → 取值区间。
 *
 * @param {object} p
 * @param {number} p.current  当前值（脏值会被 clamp）
 * @param {string} p.role     被评价者的角色（owner|member|stranger），决定上限
 * @param {number} [p.delta]  AI 提案的增减（可负）
 * @param {number} [p.absolute] 管理员指定的绝对值；给了就忽略 delta
 * @param {number} [p.maxDelta] 单次幅度上限
 * @param {number} [p.dailyCap] 滚动 24h 额度
 * @param {number} [p.spent24h] 过去 24h 已用掉的额度（Σ|applied|）
 * @param {string} [p.source]  'ai' | 'owner' | 'system'
 * @returns {{next:number, applied:number, cap:number, cappedBy:string|null,
 *            proposed:number, spentAfter:number}}
 *          cappedBy ∈ null | 'delta' | 'daily' | 'role' | 'range'
 */
export function decideAffinityChange({
  current,
  role,
  delta,
  absolute,
  maxDelta = AFFINITY_MAX_DELTA,
  dailyCap = AFFINITY_DAILY_CAP,
  spent24h = 0,
  source = 'ai',
} = {}) {
  const cap = capForRole(role);
  const base = clampAffinity(current);
  const spent = Number.isFinite(Number(spent24h)) ? Math.max(0, Number(spent24h)) : 0;
  const budget = Math.max(0, dailyCap - spent);

  let next;
  let proposed;
  let cappedBy = null;

  if (absolute !== undefined && absolute !== null) {
    // ── 管理员手动设定：只看角色上限与取值区间 ──
    // 不受单次幅度与 24h 额度限制（那是用来管 AI 的），
    // 但【仍受角色上限】：给普通人设 95 也会被压回 80 —— 这正是用户要的规则。
    proposed = Number(absolute);
    next = clampAffinity(proposed);
    if (next > cap) {
      next = cap;
      cappedBy = 'role';
    } else if (!Number.isFinite(proposed) || Math.trunc(proposed) !== next) {
      cappedBy = 'range';
    }
  } else {
    // ── AI / 系统提案：幅度 → 额度 → 上限 ──
    proposed = Number(delta);
    let d = clampDelta(delta, maxDelta);
    if (d !== Math.trunc(Number.isFinite(proposed) ? proposed : 0)) cappedBy = 'delta';

    if (d > 0 && d > budget) {
      d = budget;
      cappedBy = 'daily';
    } else if (d < 0 && -d > budget) {
      d = -budget;
      cappedBy = 'daily';
    }

    next = base + d;
    if (next > cap) {
      next = cap;
      cappedBy = 'role';
    }
    next = clampAffinity(next);
  }

  const applied = next - base;
  return {
    next,
    applied,
    cap,
    cappedBy,
    proposed: Number.isFinite(proposed) ? proposed : 0,
    spentAfter: spent + Math.abs(applied),
  };
}

/**
 * 渲染成给 AI 看/说的一句话。
 * 放在这里是为了让「数值怎么描述」只有一处定义，桥接与 CLI 不会各写一套。
 */
export function describeAffinity(value, { role, cap } = {}) {
  const v = clampAffinity(value);
  const c = Number.isFinite(Number(cap)) ? Number(cap) : capForRole(role);
  return `${v}/100（${affinityBand(v)}，上限 ${c}）`;
}

// ── 开关作用域 ────────────────────────────────────────────────────

export const AFFINITY_SCOPE_GLOBAL = 'global';

/** 会话 → 它自己的开关键。'group:1' → 'origin:group:1'。 */
export function affinityScopeFor(originKey) {
  return `origin:${String(originKey ?? '')}`;
}

/**
 * 开关判定（用户拍板：全局主开关 + 每会话独立覆盖）。
 *
 * 优先级：**会话覆盖 > 全局 > 默认开**。
 * 会话一旦被显式设置过，就完全以它为准 —— 包括「全局关了但我要单独开这个群」。
 * 这样"全局关掉"不会把某个群的单独设置也抹掉，反过来也一样。
 *
 * ★ 默认值定为「开」而不是「关」，是因为真正的总闸在 config.json 的
 *   `socialV2.affinity.enabled`（部署级、重启才变）。库里的开关是给管理员
 *   在运行期用的，两层的职责不能混：如果这里也默认关，
 *   配置打开后还得再敲一次命令才能生效，排查时极易误判成"没生效"。
 *
 * @param {string} originKey
 * @param {{global?: boolean|null, perOrigin?: boolean|null}} switches
 *        对应库里 'global' 与 'origin:<key>' 两行的 enabled（没有该行传 null）
 * @returns {boolean}
 */
export function resolveAffinityEnabled(originKey, { global = null, perOrigin = null } = {}) {
  if (perOrigin !== null && perOrigin !== undefined) return !!perOrigin;
  if (global !== null && global !== undefined) return !!global;
  return true;
}

