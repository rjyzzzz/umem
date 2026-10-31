// umem/domain/worldbookCapability —— 世界书 v2 能力表的唯一真源。
//
// 背景（计划书 T5-1）：旧实现把「v2 字段清单」写在 validate.js（类型校验）
// 与 service.js（拒绝逻辑）两处，新增一个字段要改两处，很容易出现
// “接受但不生效”或“合法值被误拒”。本表把字段、默认值、是否非默认集中在一处，
// 校验与拒绝都从它派生。
//
// L1 规则层：纯函数，不 import node:sqlite / node:http / storage / services / http。

/** v2 字段能力表。scope.* 通过 scopeKey 表达。 */
export const WORLDBOOK_V2_FIELDS = Object.freeze([
  { field: 'recursive', type: 'boolean', defaultValue: false, isNonDefault: (v) => v === true },
  {
    field: 'maxRecursiveDepth',
    type: 'integer',
    defaultValue: 0,
    isNonDefault: (v) => Number(v) > 0,
  },
  {
    field: 'exclusiveGroup',
    type: 'string',
    defaultValue: null,
    isNonDefault: (v) => v != null && String(v).trim() !== '',
  },
  {
    field: 'allowMultipleInGroup',
    type: 'boolean',
    defaultValue: false,
    isNonDefault: (v) => v === true,
  },
  { field: 'cooldownTurns', type: 'integer', defaultValue: 0, isNonDefault: (v) => Number(v) > 0 },
  { field: 'scope', scopeKey: 'groups', type: 'stringArray', defaultValue: [], isNonDefault: nonEmpty },
  { field: 'scope', scopeKey: 'speakerIds', type: 'stringArray', defaultValue: [], isNonDefault: nonEmpty },
  { field: 'scope', scopeKey: 'blockGroups', type: 'stringArray', defaultValue: [], isNonDefault: nonEmpty },
]);

function nonEmpty(value) {
  return Array.isArray(value) && value.length > 0;
}

/**
 * 递归规范化：对象键排序、数组按 canonical 值排序，用于结构化比较。
 * 刻意不用 JSON.stringify 直接比 scope —— 键顺序不同会被误判成“改成了另一个值”。
 */
export function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map(canonicalize).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
  return out;
}

export function sameStructured(a, b) {
  return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
}

/**
 * 找出当前版本不支持、且相对已存值属于“新改成非默认”的 v2 字段。
 * - 默认值 → 放行（清理不受限）；
 * - 与已存值结构化相等 → 放行（历史条目仍可编辑其它字段）；
 * - 其它非默认值 → 拒绝。
 *
 * @param {object} normalized normalizeWorldBookV2Input() 的结果
 * @param {object|null} stored normalizeEntryRow() 的结果
 * @returns {string[]} 字段名列表（scope.* 形式）
 */
export function findUnsupportedWorldBookV2Fields(normalized = {}, stored = null) {
  const problems = [];
  const existing = stored ?? {};
  const storedScope = existing.scope && typeof existing.scope === 'object' ? existing.scope : {};

  for (const spec of WORLDBOOK_V2_FIELDS) {
    const incoming = spec.scopeKey
      ? (normalized.scope ? normalized.scope[spec.scopeKey] : undefined)
      : normalized[spec.field];
    if (incoming === undefined) continue;
    if (!spec.isNonDefault(incoming)) continue;
    const oldValue = spec.scopeKey ? storedScope[spec.scopeKey] : existing[spec.field];
    if (sameStructured(incoming, oldValue)) continue;
    problems.push(spec.scopeKey ? `scope.${spec.scopeKey}` : spec.field);
  }

  return problems;
}

/** 给 HTTP 校验/文档使用：v2 字段的公开名称。 */
export function v2FieldNames() {
  return WORLDBOOK_V2_FIELDS.map((spec) => (spec.scopeKey ? `scope.${spec.scopeKey}` : spec.field));
}
