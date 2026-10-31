// umem/domain/expires —— expiresAt 三态的唯一解释（计划书 T1-4）。
//
// 三态：undefined = 未提供（沿用/默认 TTL）；null = 明确清除；数字/Date = 设定。
// 这个模块只做纯计算，不碰数据库。

export const DEFAULT_TTL_MS = Object.freeze({
  thought: 48 * 60 * 60 * 1000,
  topic: 14 * 24 * 60 * 60 * 1000,
});

export function ttlForKind(kind) {
  return DEFAULT_TTL_MS[kind] ?? null;
}

/**
 * 决定下一次写入后的 expires_at。
 *
 * @param {object} p
 * @param {boolean} p.hasExpiresAt 原始输入是否显式包含 expiresAt
 * @param {*} p.expiresAt 原始值（仅 hasExpiresAt 时有效）
 * @param {number|null} p.existingExpiresAt 已存行的过期时间
 * @param {boolean} p.wasExpired 已存行是否已过期
 * @param {number|null} p.ttlDefault 该 kind 的默认 TTL
 * @param {number} p.now
 * @param {(value:any)=>number|null} p.toTimestamp
 * @returns {number|null}
 */
export function resolveNextExpiresAt({
  hasExpiresAt,
  expiresAt,
  existingExpiresAt,
  wasExpired,
  ttlDefault,
  now,
  toTimestamp,
}) {
  if (hasExpiresAt) return expiresAt == null ? null : toTimestamp(expiresAt);
  if (existingExpiresAt == null) return null;
  if (wasExpired) return ttlDefault ? now + ttlDefault : null;
  return Number(existingExpiresAt);
}
