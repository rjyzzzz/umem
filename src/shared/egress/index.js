// shared/egress —— 外部 LLM 的发送白名单、保留策略与审计指纹。
//
// 设计口径（计划书 §24.6 / §27.4）：
// - 默认关闭；开启必须有 retentionPolicy，且 endpoint host 必须与 policy 匹配；
// - 发送体只允许 model / messages[role,content] / temperature，其它字段一律丢弃；
// - 审计只记 policyId、policyHash、inputSha256、attempt，不记正文。
//
// 本文件是 L0 叶子层：只允许 Node 内置模块。
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { AppError, ERROR_CODES } from '../errors/index.js';

const RETENTION_FIELDS = Object.freeze([
  'provider',
  'endpointHost',
  'retentionDays',
  'trainingUse',
  'approvedBy',
  'policyId',
]);

/** 稳定序列化（对象键排序），用于 policyHash / 结构化比较。 */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

export function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/**
 * 校验并归一化 retentionPolicy。
 * @param {object} policy
 * @returns {{provider:string,endpointHost:string,retentionDays:number,trainingUse:boolean,approvedBy:string,policyId:string,policyHash:string}}
 */
export function validateRetentionPolicy(policy) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    throw new AppError(
      ERROR_CODES.LLM_RETENTION_POLICY_MISSING,
      '外部 LLM 已开启，但缺少 retentionPolicy（provider/endpointHost/retentionDays/trainingUse/approvedBy/policyId）'
    );
  }
  const missing = RETENTION_FIELDS.filter((field) => {
    const value = policy[field];
    return value === undefined || value === null || value === '';
  });
  if (missing.length > 0) {
    throw new AppError(
      ERROR_CODES.LLM_RETENTION_POLICY_INVALID,
      `retentionPolicy 缺少字段：${missing.join(', ')}`
    );
  }
  const retentionDays = Number(policy.retentionDays);
  if (!Number.isFinite(retentionDays) || retentionDays < 0) {
    throw new AppError(ERROR_CODES.LLM_RETENTION_POLICY_INVALID, 'retentionPolicy.retentionDays 必须是非负数字');
  }
  if (typeof policy.trainingUse !== 'boolean') {
    throw new AppError(ERROR_CODES.LLM_RETENTION_POLICY_INVALID, 'retentionPolicy.trainingUse 必须是布尔值');
  }
  const endpointHost = String(policy.endpointHost).trim().toLowerCase();
  if (!endpointHost || /[/\s]/.test(endpointHost)) {
    throw new AppError(ERROR_CODES.LLM_RETENTION_POLICY_INVALID, 'retentionPolicy.endpointHost 必须是 host（不含协议/路径）');
  }
  const normalized = {
    provider: String(policy.provider),
    endpointHost,
    retentionDays,
    trainingUse: policy.trainingUse,
    approvedBy: String(policy.approvedBy),
    policyId: String(policy.policyId),
  };
  normalized.policyHash = sha256Hex(stableStringify(normalized));
  return normalized;
}

/** 从 env 读取 retention policy（JSON）；不是唯一解析器，入口层可覆盖。 */
export function retentionPolicyFromEnv(env = {}) {
  const raw = env.UMEM_LLM_RETENTION_POLICY;
  if (raw === undefined || raw === '') return null;
  try {
    return JSON.parse(raw);
  } catch {
    throw new AppError(ERROR_CODES.LLM_RETENTION_POLICY_INVALID, 'UMEM_LLM_RETENTION_POLICY 不是合法 JSON');
  }
}

export function endpointHostOf(endpoint) {
  try {
    return new URL(String(endpoint)).hostname.toLowerCase();
  } catch {
    throw new AppError(ERROR_CODES.LLM_ENDPOINT_NOT_APPROVED, 'LLM endpoint 不是合法 URL');
  }
}

/** 发送前断言 endpoint 的 host 与已批准 policy 完全一致。 */
export function assertEndpointApproved(endpoint, policy) {
  if (!policy) {
    throw new AppError(
      ERROR_CODES.LLM_RETENTION_POLICY_MISSING,
      '外部 LLM 缺少 retentionPolicy，拒绝发送'
    );
  }
  const host = endpointHostOf(endpoint);
  if (host !== policy.endpointHost) {
    throw new AppError(
      ERROR_CODES.LLM_ENDPOINT_NOT_APPROVED,
      `LLM endpoint host（${host}）未在 retentionPolicy.endpointHost（${policy.endpointHost}）中批准`
    );
  }
  return host;
}

/**
 * 构造发送体白名单。任何不在白名单里的字段（调用方扩展、调试字段、密钥）都不会被发送。
 * @param {{model:string, system:string, prompt:string, temperature?:number}} p
 */
export function buildLlmPayload({ model, system, prompt, temperature = 0.2 }) {
  if (typeof system !== 'string' || typeof prompt !== 'string') {
    throw new AppError(ERROR_CODES.FIELD_TYPE, 'LLM system/prompt 必须是字符串');
  }
  const allowed = {
    model: String(model),
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prompt },
    ],
    temperature: Number(temperature),
  };
  // 只允许上述三个顶层字段；即便调用方传了 tools/response_format/metadata，也不会进入 payload。
  return JSON.parse(JSON.stringify(allowed));
}

/**
 * 生成一条可审计的 egress 记录（不含正文）。
 * @param {{policy:object, input:string, attempt:number, endpointHost:string}} p
 */
export function egressRecord({ policy, input, attempt, endpointHost }) {
  return {
    action: 'llm_egress',
    policyId: policy.policyId,
    policyHash: policy.policyHash,
    endpointHost,
    inputSha256: sha256Hex(input),
    attempt,
  };
}

/** 默认审计：写到 `UMEM_LLM_EGRESS_LOG`（JSONL）；未配置则 no-op。 */
export function createFileEgressAudit(filePath) {
  if (!filePath) return () => {};
  return (record) => {
    appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
  };
}
