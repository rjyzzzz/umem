// umem/domain/sensitivityPolicy —— 敏感度默认值与下限的唯一规则（计划书 T1-2/T1-3）。
import { defaultSensitivity, clampSensitivity } from '../constants.js';

/**
 * 输入敏感度的归一：显式数字优先，否则按来源形态推断默认值。
 * 注意：这是「写入时的有效值」，不是「调用方可以降级到 0」的许可证；
 * service/HTTP 层仍可再叠加下限策略。
 */
export function effectiveSensitivity({ sensitivity, originKind }) {
  if (typeof sensitivity === 'number') return clampSensitivity(sensitivity);
  return clampSensitivity(defaultSensitivity(originKind) ?? 0);
}

/** 重新写入时只能升不能降（沿用旧行的较高敏感度）。 */
export function maxSensitivity(existingValue, incomingValue) {
  return Math.max(clampSensitivity(existingValue), clampSensitivity(incomingValue));
}
