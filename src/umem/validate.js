// validate.js —— HTTP 边界的手写校验器（零依赖）
//
// 目的：
//   1. 客户端输入错误一律在边界被拦下并返回 400，不要让 SQLite 的 CHECK 约束
//      在更深处抛异常（那会被映射成 500，既难定位又像是服务端故障）。
//   2. 校验失败时【不产生任何写入】（本层只做纯函数校验，不碰数据库）。
//   3. 不把所有 SQLite 异常都吞成 400：真正的内部故障仍由 server 的 mapError 映射 500；
//      只有明确的唯一约束冲突映射成 409。
import { KINDS, ORIGIN_KINDS } from './constants.js';
import { WORLDBOOK_V2_FIELDS } from './domain/worldbookCapability.js';
import { ERROR_CODES } from '../shared/errors/index.js';

export const LIMITS = Object.freeze({
  TEXT: 64 * 1024,
  EVIDENCE: 8 * 1024,
  EVIDENCE_REF: 512,
  EXTRA_BYTES: 8 * 1024,
  IDENTITY: 64,
  ORIGIN_KEY: 200,
  TITLE: 200,
  CONTENT: 64 * 1024,
  KEYWORD: 200,
  KEYWORDS: 50,
  LIMIT_MAX: 500,
  NOTE: 500,
  // 世界书 resolve / inject 的请求体边界
  SCAN_TEXT: 200 * 1024,
  OPTIONS_BYTES: 16 * 1024,
  ENTRY_IDS: 200,
  TURN_MAX: 1_000_000,
});

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.status = 400;
  }
}

function fail(name, message) {
  throw new ValidationError(`${name} ${message}`);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export function requireObject(name, value) {
  if (!isPlainObject(value)) fail(name, '必须是 JSON 对象');
  return value;
}

/**
 * 校验一个短字符串（身份、枚举、id 之类）。
 * 默认拒绝控制字符 —— 它们会被原样写进审计与日志，制造不可见污染。
 */
export function validateString(name, value, {
  required = false,
  min = 0,
  max = 200,
  trim = false,
  allowControl = false,
} = {}) {
  if (value === undefined || value === null) {
    if (required) fail(name, '必填');
    return undefined;
  }
  if (typeof value !== 'string') fail(name, '必须是字符串');
  const v = trim ? value.trim() : value;
  if (v.length < min) fail(name, `长度不能小于 ${min}`);
  if (v.length > max) fail(name, `长度不能超过 ${max}`);
  if (!allowControl && CONTROL_CHARS.test(v)) fail(name, '不能包含控制字符');
  return v;
}

export function validateEnum(name, value, allowed, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) fail(name, '必填');
    return undefined;
  }
  if (typeof value !== 'string' || !allowed.includes(value)) {
    fail(name, `必须是 ${allowed.join(' / ')} 之一`);
  }
  return value;
}

export function validateInt(name, value, { required = false, min, max, strict = false } = {}) {
  if (value === undefined || value === null) {
    if (required) fail(name, '必填');
    return undefined;
  }
  // strict：只接受真数字（内部调用用），不做字符串强转 —— 否则 '3' 会被当成 3 绕过类型检查
  const n = typeof value === 'number' ? value : (strict ? NaN : Number(value));
  if (!Number.isFinite(n) || !Number.isInteger(n)) fail(name, '必须是整数');
  if (min !== undefined && n < min) fail(name, `不能小于 ${min}`);
  if (max !== undefined && n > max) fail(name, `不能大于 ${max}`);
  return n;
}

export function validateBool(name, value, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) fail(name, '必填');
    return undefined;
  }
  if (typeof value !== 'boolean') fail(name, '必须是布尔值');
  return value;
}

/** 身份：'qq:123' / 'name:张三' / 'ai' / 'system' 这类，统一限制长度与字符。 */
export function validateIdentity(name, value, { required = false } = {}) {
  const v = validateString(name, value, {
    required,
    min: required ? 1 : 0,
    max: LIMITS.IDENTITY,
    trim: true,
  });
  if (v !== undefined && v === '') fail(name, '不能为空');
  return v;
}

/** 分页 limit：只接受 1..500 的整数，避免上限被绕过或 NaN 传进 SQL。 */
export function validateLimit(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = validateInt('limit', value, { min: 1, max: LIMITS.LIMIT_MAX });
  return n;
}

/** JSON 字段的字节上限：先序列化再量，防止「小字符串、大对象」。 */
export function validateJsonSize(name, value, maxBytes) {
  if (value === undefined || value === null) return undefined;
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    fail(name, '不是可序列化的 JSON');
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    fail(name, `序列化后不能超过 ${maxBytes} 字节`);
  }
  return value;
}

/** 时间：接受 epoch(ms) 或可解析的日期字符串，统一转成 epoch ms。
 *  `null` 是【明确清除过期时间】的语义，必须与「未提供」区分开。 */
export function validateTimestamp(name, value, { required = false } = {}) {
  if (value === undefined) {
    if (required) fail(name, '必填');
    return undefined;
  }
  if (value === null) {
    if (required) fail(name, '必填');
    return null;
  }
  if (value instanceof Date) {
    const t = value.getTime();
    if (!Number.isFinite(t)) fail(name, '不是合法时间');
    return t;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(name, '不是合法时间戳');
    return Math.floor(value);
  }
  if (typeof value === 'string') {
    const t = Date.parse(value);
    if (!Number.isFinite(t)) fail(name, '不是合法时间');
    return t;
  }
  fail(name, '必须是 epoch 毫秒或日期字符串');
  return undefined;
}

/**
 * POST /api/memory 的请求体校验。
 * 返回【只包含已知字段】的规范化对象，未知字段一律丢弃（避免把任意键带进存储层）。
 */
export function validateMemoryInput(body) {
  const b = requireObject('请求体', body);

  const text = validateString('text', b.text, {
    required: true,
    min: 1,
    max: LIMITS.TEXT,
  });

  const out = {
    kind: validateEnum('kind', b.kind, KINDS) ?? 'note',
    subject: validateString('subject', b.subject, { max: LIMITS.ORIGIN_KEY }) ?? 'self',
    author: validateIdentity('author', b.author) ?? 'system',
    text,
    sensitivity: validateInt('sensitivity', b.sensitivity, { min: 0, max: 3 }),
    originKey: validateString('originKey', b.originKey, { max: LIMITS.ORIGIN_KEY }),
    originKind: validateEnum('originKind', b.originKind, ORIGIN_KINDS),
    evidence: validateString('evidence', b.evidence, {
      max: LIMITS.EVIDENCE,
      allowControl: true, // evidence 是逐字原文，可能含换行
    }),
    evidenceRef: validateString('evidenceRef', b.evidenceRef, { max: LIMITS.EVIDENCE_REF }),
    extra: validateJsonSize('extra', b.extra, LIMITS.EXTRA_BYTES),
  };

  // ★ 只有请求体里真的出现了 expiresAt 才写这个键：
  //   undefined = 未提供（沿用已有/默认 TTL），null = 明确清除过期时间。
  if (Object.prototype.hasOwnProperty.call(b, 'expiresAt')) {
    out.expiresAt = validateTimestamp('expiresAt', b.expiresAt);
  }

  return out;
}

/** 允许原地修改的字段（正文/身份字段不可变，见计划书 §25.3）。 */
const MEMORY_PATCHABLE_FIELDS = Object.freeze([
  'sensitivity',
  'evidence',
  'evidenceRef',
  'extra',
  'expiresAt',
  'status',
]);

const MEMORY_IMMUTABLE_FIELDS = Object.freeze(['kind', 'subject', 'text']);

function failWithCode(code, message) {
  const error = new ValidationError(message);
  error.code = code;
  throw error;
}

/**
 * PATCH /api/memory/:id 的请求体校验。
 *
 * 返回只包含「确实提供且合法」的字段；`as` / `actor` 由调用方单独取。
 * 正文 `text`、`kind`、`subject` 属于身份字段：变化即另一条记忆，必须走 replace。
 */
export function validateMemoryPatchInput(body) {
  const b = requireObject('请求体', body);

  for (const field of MEMORY_IMMUTABLE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(b, field)) {
      failWithCode(
        ERROR_CODES.MEMORY_IMMUTABLE_FIELD,
        `${field} 不可原地修改（正文替换请用 POST /api/memory/replace）`
      );
    }
  }

  const has = (key) => Object.prototype.hasOwnProperty.call(b, key);
  const out = {};

  if (has('sensitivity')) {
    const value = validateInt('sensitivity', b.sensitivity, { min: 0, max: 3 });
    if (value !== undefined) out.sensitivity = value;
  }
  if (has('evidence')) {
    out.evidence = b.evidence === null
      ? null
      : validateString('evidence', b.evidence, { max: LIMITS.EVIDENCE, allowControl: true });
  }
  if (has('evidenceRef')) {
    out.evidenceRef = b.evidenceRef === null
      ? null
      : validateString('evidenceRef', b.evidenceRef, { max: LIMITS.EVIDENCE_REF });
  }
  if (has('extra')) {
    out.extra = b.extra === null
      ? null
      : validateJsonSize('extra', b.extra, LIMITS.EXTRA_BYTES);
  }
  if (has('expiresAt')) {
    out.expiresAt = validateTimestamp('expiresAt', b.expiresAt);
  }
  if (has('status')) {
    const status = validateEnum('status', b.status, ['active', 'archived', 'restore', 'archive']);
    if (status !== undefined) {
      out.status = status === 'active' || status === 'restore' ? 'active' : 'archived';
    }
  }

  // 只允许表内字段；不认识的字段静默忽略（与 POST /api/memory 一致）。
  for (const key of Object.keys(out)) {
    if (!MEMORY_PATCHABLE_FIELDS.includes(key)) delete out[key];
  }
  return out;
}

/**
 * POST /api/memory/replace 的请求体校验：`id` 指向旧行，其余字段按新建一条记忆校验。
 * 新正文必填；正文与旧行相同由 service 拒绝（MEMORY_REPLACE_UNCHANGED）。
 */
export function validateMemoryReplaceInput(body) {
  const b = requireObject('请求体', body);
  const id = validateInt('id', b.id, { required: true, min: 1 });
  const input = validateMemoryInput(b);

  // ★ replace 的语义是「未提供的字段沿用旧行」。validateMemoryInput 会给
  //   kind/subject/author 补默认值，并把其余字段以 undefined 键返回；如果原样
  //   交给 service，hasOwnProperty 会把这些“校验器补的默认值”误判成调用方显式
  //   传入，导致 HTTP replace 静默把 kind/subject/author/sensitivity 重置成默认值。
  //   这里只保留调用方在原始 body 里真正出现过的键（text 必填，始终保留）。
  const replaceFields = [
    'kind', 'subject', 'author', 'sensitivity',
    'originKey', 'originKind', 'evidence', 'evidenceRef', 'extra', 'expiresAt',
  ];
  for (const field of replaceFields) {
    if (!Object.prototype.hasOwnProperty.call(b, field)) delete input[field];
  }
  return { id, input };
}

/** POST /api/person 的请求体校验。 */
export function validatePersonInput(body) {
  const b = requireObject('请求体', body);
  return {
    personId: validateIdentity('personId', b.personId, { required: true }),
    display: validateString('display', b.display, { max: LIMITS.NOTE }),
    role: validateEnum('role', b.role, ['owner', 'member', 'stranger']),
    accessLevel: validateInt('accessLevel', b.accessLevel, { min: 0, max: 3 }),
  };
}

/** POST /api/person/grant 的请求体校验。 */
export function validateGrantInput(body) {
  const b = requireObject('请求体', body);
  return {
    personId: validateIdentity('personId', b.personId, { required: true }),
    accessLevel: validateInt('accessLevel', b.accessLevel, { required: true, min: 0, max: 3 }),
    note: validateString('note', b.note, { max: LIMITS.NOTE }),
  };
}

const WORLD_BOOK_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** POST /api/worldbook/book 的请求体校验（书是运维内容，字段少而稳定）。 */
export function validateWorldBookBookInput(body) {
  const b = requireObject('请求体', body);
  const id = validateString('id', b.id, { required: true, max: 64, trim: true });
  if (!WORLD_BOOK_ID_RE.test(id)) {
    fail('id', '只能包含字母、数字、下划线、点、冒号或短横线（1~64 位）');
  }
  return {
    id,
    title: validateString('title', b.title, { required: true, max: LIMITS.TITLE }),
    description: validateString('description', b.description, { max: 2000, allowControl: true }),
    enabled: validateBool('enabled', b.enabled),
    priority: validateInt('priority', b.priority, { min: -1000, max: 1000 }),
    maxEntries: validateInt('maxEntries', b.maxEntries, { min: 1, max: 10000 }),
    charBudget: validateInt('charBudget', b.charBudget, { min: 1, max: LIMITS.CONTENT }),
  };
}

/** POST /api/worldbook/entry 的请求体校验（字段语义见 worldbook.js 的 normalizeEntryRow）。 */
export function validateWorldBookInput(body) {
  const b = requireObject('请求体', body);

  const id = validateString('id', b.id, { required: true, max: 64, trim: true });
  if (!WORLD_BOOK_ID_RE.test(id)) {
    fail('id', '只能包含字母、数字、下划线、点、冒号或短横线（1~64 位）');
  }

  const keywords = (name, value) => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) fail(name, '必须是字符串数组');
    if (value.length > LIMITS.KEYWORDS) fail(name, `最多 ${LIMITS.KEYWORDS} 条`);
    return value.map((item, i) => {
      if (typeof item !== 'string') fail(`${name}[${i}]`, '必须是字符串');
      if (item.length > LIMITS.KEYWORD) fail(`${name}[${i}]`, `长度不能超过 ${LIMITS.KEYWORD}`);
      return item;
    });
  };

  return {
    id,
    bookId: validateString('bookId', b.bookId, { max: 64 }),
    title: validateString('title', b.title, { required: true, max: LIMITS.TITLE }),
    enabled: validateBool('enabled', b.enabled),
    content: validateString('content', b.content, {
      required: true,
      max: LIMITS.CONTENT,
      allowControl: true,
    }),
    primaryKeywords: keywords('primaryKeywords', b.primaryKeywords),
    secondaryKeywords: keywords('secondaryKeywords', b.secondaryKeywords),
    activationLogic: validateEnum('activationLogic', b.activationLogic, [
      'all_primary',
      'any_primary',
      'any_primary_and_secondary',
      'any',
    ]),
    constant: validateBool('constant', b.constant),
    recursive: validateBool('recursive', b.recursive),
    maxRecursiveDepth: validateInt('maxRecursiveDepth', b.maxRecursiveDepth, { min: 0, max: 10 }),
    caseSensitive: validateBool('caseSensitive', b.caseSensitive),
    wholeWord: validateBool('wholeWord', b.wholeWord),
    regex: validateBool('regex', b.regex),
    exclusiveGroup: validateString('exclusiveGroup', b.exclusiveGroup, { max: 64 }),
    allowMultipleInGroup: validateBool('allowMultipleInGroup', b.allowMultipleInGroup),
    priority: validateInt('priority', b.priority, { min: -1000, max: 1000 }),
    sortOrder: validateInt('sortOrder', b.sortOrder, { min: -1000, max: 1000 }),
    charBudget: validateInt('charBudget', b.charBudget, { min: 1, max: LIMITS.CONTENT }),
    cooldownTurns: validateInt('cooldownTurns', b.cooldownTurns, { min: 0, max: 1000 }),
    minActivationScore: validateInt('minActivationScore', b.minActivationScore, { min: 0, max: 1000 }),
    scope: validateJsonSize('scope', b.scope, 4 * 1024),
    tags: keywords('tags', b.tags),
    notes: validateString('notes', b.notes, { max: 2000, allowControl: true }),
    source: validateString('source', b.source, { max: 32 }),
  };
}

/**
 * JSON 对象校验：必须是普通对象（不是数组/null），可选限制序列化后的大小。
 * 用于 `worldbook/resolve` 的 options 这类「结构由调用方决定」的字段。
 */
export function validateObject(name, value, { required = false, maxBytes } = {}) {
  if (value === undefined || value === null) {
    if (required) fail(name, '必填');
    return undefined;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    fail(name, '必须是对象');
  }
  if (maxBytes) validateJsonSize(name, value, maxBytes);
  return value;
}

/** 字符串数组：限制条目数与单项长度，逐项校验类型。 */export function validateStringArray(name, value, {
  required = false,
  maxItems = LIMITS.ENTRY_IDS,
  maxLen = 64,
} = {}) {
  if (value === undefined || value === null) {
    if (required) fail(name, '必填');
    return undefined;
  }
  if (!Array.isArray(value)) fail(name, '必须是字符串数组');
  if (value.length > maxItems) fail(name, `最多 ${maxItems} 项`);
  return value.map((item, i) => {
    if (typeof item !== 'string') fail(`${name}[${i}]`, '必须是字符串');
    if (item.length === 0) fail(`${name}[${i}]`, '不能为空');
    if (item.length > maxLen) fail(`${name}[${i}]`, `长度不能超过 ${maxLen}`);
    return item;
  });
}

/**
 * 世界书 v2 字段的【统一规范化 + 类型校验】。
 *
 * 为什么必须规范化：旧实现用 `payload.recursive === true` 判断，
 * 内部调用传 `1` 或 `'true'` 就能绕过拒绝逻辑，把不生效的配置写进库里。
 * HTTP、CLI、内部调用都必须先经过这里，再判断「是否非默认值」。
 *
 * 类型规则（不合法一律 400，不静默转换）：
 * - `recursive` / `allowMultipleInGroup`：真布尔值
 * - `maxRecursiveDepth` / `cooldownTurns`：整数
 * - `exclusiveGroup`：字符串
 * - `scope`：对象（或 JSON 字符串），其中 groups/speakerIds/blockGroups/sessions/blockSessions
 *   必须是字符串数组
 *
 * 只返回「调用方确实提供了」的字段，未提供的字段不出现在结果里。
 */
export function normalizeWorldBookV2Input(input = {}) {
  const out = {};
  let scopeNormalized = false;

  // ★ 字段清单来自 domain/worldbookCapability.js；这里只负责“类型 → 校验器”的映射。
  //   新增 v2 字段时只改能力表，不再漏改第二处。
  for (const spec of WORLDBOOK_V2_FIELDS) {
    if (spec.scopeKey) {
      if (input.scope === undefined || scopeNormalized) continue;
      out.scope = normalizeScope(input.scope);
      scopeNormalized = true;
      continue;
    }
    if (input[spec.field] === undefined) continue;
    const value = input[spec.field];
    if (spec.type === 'boolean') {
      out[spec.field] = validateBool(spec.field, value);
    } else if (spec.type === 'integer') {
      out[spec.field] = validateInt(spec.field, value, {
        min: 0,
        max: spec.field === 'cooldownTurns' ? 1000 : 10,
        strict: true,
      });
    } else if (spec.type === 'string') {
      out[spec.field] = validateString(spec.field, value, { max: 64 });
    }
  }

  return out;
}

function normalizeScope(raw) {
  let scope = raw;
  if (typeof scope === 'string') {
    const trimmed = scope.trim();
    if (trimmed === '') scope = {};
    else {
      try {
        scope = JSON.parse(trimmed);
      } catch {
        fail('scope', '必须是 JSON 对象');
      }
    }
  }
  if (scope === null) scope = {};
  if (typeof scope !== 'object' || Array.isArray(scope)) fail('scope', '必须是对象');

  const out = { ...scope };
  if (out.global !== undefined) {
    out.global = validateBool('scope.global', out.global);
  }
  for (const key of ['groups', 'speakerIds', 'blockGroups', 'sessions', 'blockSessions']) {
    if (out[key] === undefined) continue;
    out[key] = validateStringArray(`scope.${key}`, out[key], { maxItems: 200, maxLen: 64 });
  }
  return out;
}
