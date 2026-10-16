// constants.js
// 统一记忆库的受控词表与分级常量。
//
// ★ 敏感度分级与角色默认权限是【安全模型的一部分】。
//   改这里等于改权限边界，动之前先想清楚后果。

/** 敏感度分级。做成对象（名字 → 等级值），代码里可直接写 `SENSITIVITY.confidential`。 */
export const SENSITIVITY = Object.freeze({
  normal: 0,       // 普通 —— 群里可以随便说
  private: 1,      // 隐私 —— 只有熟识的人能听
  confidential: 2, // 机密 —— 只有主人和本人
  sensitive: 3,    // 敏感 —— 只有主人
});

/** 按等级值反查名字用的顺序表（下标即等级）。 */
export const SENSITIVITY_ORDER = Object.freeze(['normal', 'private', 'confidential', 'sensitive']);

/** 等级值 → 中文名，用于给人看 / 让 AI 措辞。 */
export const SENSITIVITY_NAMES = Object.freeze({
  0: '普通',
  1: '隐私',
  2: '机密',
  3: '敏感',
});

/** 记忆种类。 */
export const KINDS = Object.freeze([
  'topic',      // 进行中的话题（桥接的 activeTopic）
  'thought',    // 想说还没说的话（桥接的 pendingThought）
  'impression', // 对某人的印象（桥接的 memberImpression）
  'fact',       // 事实性记忆
  'event',      // 发生过的某件事
  'note',       // 其它备注
]);

/** 角色。owner 可读全部等级。 */
export const ROLES = Object.freeze(['owner', 'member', 'stranger']);

/** 角色的默认可读等级（建档时若没显式给 accessLevel 就用这个）。 */
export const ROLE_DEFAULT_LEVEL = Object.freeze({
  owner: 3,
  member: 1,
  stranger: 0,
});

export const STATUS = Object.freeze(['active', 'archived', 'deleted']);

/** 来源形态。用于推断默认敏感度。 */
export const ORIGIN_KINDS = Object.freeze(['private', 'group', 'manual', 'imported']);

export const MAX_LEVEL = 3;

/** 把任意输入压成合法的 0..3 整数；无法解析时按 0 处理。 */
export function clampSensitivity(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(MAX_LEVEL, Math.max(0, Math.trunc(n)));
}

/** 等级值 → 英文名。 */
export function levelName(value) {
  return SENSITIVITY_ORDER[clampSensitivity(value)];
}

/**
 * 按来源形态推断默认敏感度。
 * 私聊里说的话默认算隐私（1），群里说的默认普通（0）。
 * 这个默认值决定了「合并之后，私聊记忆会不会被随便调出来」，所以要显式可查。
 */
export function defaultSensitivity(originKind) {
  return originKind === 'private' ? 1 : 0;
}

/** 角色的默认等级。未知角色按 0（stranger）处理，不 fail-open。 */
export function defaultLevelForRole(role) {
  const lvl = ROLE_DEFAULT_LEVEL[role];
  return Number.isFinite(lvl) ? lvl : 0;
}
