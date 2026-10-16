// acl.js
// 访问控制 —— 本模块的【安全边界】。只有这里能决定「谁能看什么」。
//
// ★ 核心约定：`as`（以谁的身份查询）必须由调用方（桥接/CLI）服务端注入，
//   绝不能让被约束的那一方（AI、QQ 用户）自己填 —— 否则提权是免费的。
//   本文件只负责「给定身份，判定可读性」，不负责识别身份。

import {
  ROLE_DEFAULT_LEVEL,
  clampSensitivity,
  levelName,
} from './constants.js';

/** 库里查不到的人一律按 stranger / 0 处理 —— 不 fail-open。 */
const UNKNOWN_PERSON = Object.freeze({
  person_id: '',
  display: null,
  role: 'stranger',
  access_level: 0,
});

/**
 * 把数据库行 / 任意输入规范化成内部 person 形状。
 * 缺失或非法的字段一律落到最保守的取值。
 */
export function resolvePerson(person) {
  if (!person) return UNKNOWN_PERSON;

  const role = ROLE_DEFAULT_LEVEL[person.role] === undefined ? 'stranger' : person.role;
  const rawLevel = person.access_level ?? person.accessLevel;
  const accessLevel = rawLevel === undefined || rawLevel === null
    ? (ROLE_DEFAULT_LEVEL[role] ?? 0)
    : clampSensitivity(rawLevel);

  return {
    person_id: String(person.person_id ?? person.personId ?? ''),
    display: person.display ?? null,
    role,
    access_level: accessLevel,
  };
}

/**
 * 可读判定。三者满足其一即可读：
 *   1. 主人（owner）全通
 *   2. 自己写的自己总能看
 *   3. 记忆敏感度 <= 该人的可读等级
 */
export function canRead(person, mem) {
  if (!mem) return false;
  const p = resolvePerson(person);

  if (p.role === 'owner') return true;
  if (p.person_id && mem.author === p.person_id) return true;

  return clampSensitivity(mem.sensitivity) <= p.access_level;
}

/**
 * 裁剪候选集合。
 * 返回被隐藏的【条数】和【最高隐藏等级】，但不返回被隐藏的内容 ——
 * 让 AI 能说「有些事我不能在这讲」，同时一个字都不泄露。
 */
export function filterReadable(person, mems) {
  const items = [];
  let hiddenCount = 0;
  let hiddenMaxLevel = -1;

  for (const mem of mems ?? []) {
    if (canRead(person, mem)) {
      items.push(mem);
    } else {
      hiddenCount += 1;
      hiddenMaxLevel = Math.max(hiddenMaxLevel, clampSensitivity(mem.sensitivity));
    }
  }

  return { items, hiddenCount, hiddenMaxLevel };
}

function parseExtra(raw) {
  if (raw === null || raw === undefined || raw === '') return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 输出给调用方的形状：驼峰化 + 附上敏感度名字，便于 AI 措辞。
 * 注意：这里【不做】权限判断，调用前必须已经过 filterReadable。
 */
export function redactMemory(mem) {
  return {
    id: Number(mem.id),
    kind: mem.kind,
    subject: mem.subject,
    author: mem.author,
    text: mem.text,
    sensitivity: clampSensitivity(mem.sensitivity),
    sensitivityName: levelName(mem.sensitivity),
    originKey: mem.origin_key ?? null,
    originKind: mem.origin_kind ?? null,
    evidence: mem.evidence ?? null,
    evidenceRef: mem.evidence_ref ?? null,
    extra: parseExtra(mem.extra),
    createdAt: mem.created_at,
    updatedAt: mem.updated_at,
    lastUsedAt: mem.last_used_at ?? null,
    expiresAt: mem.expires_at ?? null,
    status: mem.status,
  };
}
