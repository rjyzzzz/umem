// umem/services/memoryService —— 记忆 metadata 修改与正文替换的唯一写路径。
//
// 背景（计划书 §25.3 / P3）：
// - `Store.updateMemory()` 是底层 repo：主表 UPDATE + FTS 重建 + 事务；
// - 业务规则（哪些字段不可原地改、replace 如何归档旧行、审计写什么）必须在 service 层，
//   否则 HTTP / CLI / 内部调用会各自复制一套，迟早漂移。
//
// 本文件不写 SQL，只调用 Store 的 repo 方法；所有「多步写」都在 store.transaction() 内。
import { resolvePerson } from '../acl.js';
import {
  validateMemoryInput,
  validateMemoryPatchInput,
} from '../validate.js';
import { ERROR_CODES } from '../../shared/errors/index.js';

function httpError(message, status, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function parseExtra(raw) {
  if (raw === null || raw === undefined || raw === '') return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function assertMemoryId(id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n < 1) {
    throw httpError('id 必须是正整数', 400, ERROR_CODES.FIELD_TYPE);
  }
  return n;
}

/**
 * 写权限：owner 可改任意行；其他人只能改自己写的行。
 *
 * 为什么不沿用 `canRead`：可读 != 可改。stranger(0) 能读公开记忆，
 * 但不应因此获得修改别人记忆（含敏感度/生命周期）的权力。
 * 服务身份（不传 as）走运维路径，不受此限制。
 */
function assertCanEdit(store, existing, as) {
  if (as === null || as === undefined) return;
  const person = resolvePerson(store.getPerson(String(as)));
  if (person.role === 'owner') return;
  if (person.person_id && existing.author === person.person_id) return;
  throw httpError('权限不足：只能修改自己写的记忆', 403, ERROR_CODES.AUTH_FAILED);
}

/**
 * 修改一条记忆的 metadata / lifecycle（正文不可变）。
 *
 * @param {object} store Store 实例
 * @param {{id:number, patch:object, as?:string, actor?:string}} p
 * @returns {object} 更新后的 memory 行
 */
export function patchMemory(store, { id, patch, as = null, actor = null } = {}) {
  const memoryId = assertMemoryId(id);
  const normalized = validateMemoryPatchInput(patch);
  if (Object.keys(normalized).length === 0) {
    throw httpError('没有可更新的字段', 400, ERROR_CODES.FIELD_REQUIRED);
  }

  const existing = store.getMemory(memoryId);
  if (!existing) throw httpError('记忆不存在', 404, ERROR_CODES.MEMORY_NOT_FOUND);
  assertCanEdit(store, existing, as);

  return store.transaction(() => {
    const updated = store.updateMemory(memoryId, normalized);
    if (!updated) throw httpError('记忆不存在', 404, ERROR_CODES.MEMORY_NOT_FOUND);
    store.audit({
      actor: actor ?? as ?? 'system',
      action: 'memory.patch',
      target: String(memoryId),
      detail: {
        fields: Object.keys(normalized),
        // 只记状态类字段，不把 evidence / extra 正文写进审计
        sensitivity: updated.sensitivity,
        status: updated.status,
        expiresAt: updated.expires_at ?? null,
      },
    });
    return updated;
  });
}

/**
 * 用一条新记忆替换旧正文：同一事务内「新建 + 归档旧行」。
 *
 * - 旧行：`status='archived'`，`extra.replacedBy=<新 id>`；
 * - 新行：`extra.replaces=<旧 id>`，其余未提供字段沿用旧行；
 * - 审计：`memory.replace`（不记正文）。
 *
 * 唯一键 `(kind,subject,text)` 含正文，所以新旧正文不同时不会冲突；
 * 若新正文已属于另一条记忆，拒绝（409），避免静默 upsert 到别人那条。
 *
 * @param {object} store Store 实例
 * @param {{id:number, input:object, as?:string, actor?:string}} p
 * @returns {{memory:object, replaced:number, outcome:string}}
 */
export function replaceMemory(store, { id, input, as = null, actor = null } = {}) {
  const oldId = assertMemoryId(id);
  const normalized = validateMemoryInput(input ?? {});
  const existing = store.getMemory(oldId);
  if (!existing) throw httpError('记忆不存在', 404, ERROR_CODES.MEMORY_NOT_FOUND);
  assertCanEdit(store, existing, as);

  // validateMemoryInput 会给 kind/subject/author 补默认值；replace 必须区分
  // 「调用方真的传了」与「校验器补的默认」，否则会静默把旧行的 kind/author 改掉。
  const hasInput = (key) => Object.prototype.hasOwnProperty.call(input ?? {}, key);

  if (normalized.text === existing.text) {
    throw httpError(
      'replace 的新正文必须与旧正文不同（正文相同请直接使用原记忆）',
      400,
      ERROR_CODES.MEMORY_REPLACE_UNCHANGED
    );
  }
  if (as !== null && as !== undefined && hasInput('author') && normalized.author !== as) {
    throw httpError('普通身份不能指定 author（只能替换自己的记忆）', 403, ERROR_CODES.PRINCIPAL_CANNOT_SET_AUTHOR);
  }

  const kind = hasInput('kind') ? normalized.kind : existing.kind;
  const subject = hasInput('subject') ? normalized.subject : existing.subject;
  const duplicate = store.findMemoryByKey({ kind, subject, text: normalized.text });
  if (duplicate && Number(duplicate.id) !== oldId) {
    throw httpError(
      '新正文已经属于另一条记忆（唯一键冲突）',
      409,
      ERROR_CODES.MEMORY_KEY_CONFLICT
    );
  }

  const oldExtra = parseExtra(existing.extra);
  const newExtra = {
    ...oldExtra,
    ...(normalized.extra && typeof normalized.extra === 'object' ? normalized.extra : {}),
    replaces: oldId,
  };

  const payload = {
    kind,
    subject,
    author: hasInput('author') ? normalized.author : existing.author,
    text: normalized.text,
    sensitivity: hasInput('sensitivity') ? normalized.sensitivity : existing.sensitivity,
    originKey: normalized.originKey ?? existing.origin_key,
    originKind: normalized.originKind ?? existing.origin_kind,
    evidence: normalized.evidence ?? existing.evidence,
    evidenceRef: normalized.evidenceRef ?? existing.evidence_ref,
    extra: newExtra,
  };
  // 旧行的过期时间必须被继承；显式 null 也要保留（否则 remember 会套默认 TTL）。
  payload.expiresAt = Object.prototype.hasOwnProperty.call(normalized, 'expiresAt')
    ? normalized.expiresAt
    : existing.expires_at;

  return store.transaction(() => {
    let outcome = 'created';
    const created = store.remember(payload, {
      onOutcome: (value) => { outcome = value; },
    });
    if (!created) throw httpError('替换失败：新记忆未写入', 500, ERROR_CODES.INTERNAL);

    const archived = store.updateMemory(oldId, {
      status: 'archived',
      extra: {
        ...oldExtra,
        replacedBy: Number(created.id),
      },
    });
    if (!archived) throw httpError('替换失败：旧记忆未归档', 500, ERROR_CODES.INTERNAL);

    store.audit({
      actor: actor ?? as ?? 'system',
      action: 'memory.replace',
      target: String(oldId),
      detail: {
        replaces: oldId,
        replacedBy: Number(created.id),
        outcome,
        kind,
        subject,
      },
    });

    return { memory: created, replaced: oldId, outcome };
  });
}
