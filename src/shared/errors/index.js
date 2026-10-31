// shared/errors —— 跨 core / collect / extract / memory / bridge 的错误类型与机器码。
//
// 这里只放「稳定契约」：HTTP 层把 code 原样返回给客户端，日志可以按 code 聚合；
// 人类可读的 error 文案可以改，code 不允许随文案漂移。
//
// 架构约束：本文件是 L0 叶子层，只允许 Node 内置模块，不得 import src/ 下任何内部模块。

/** 机器可读错误码（与计划书 §21.3 / §25.5 对齐）。 */
export const ERROR_CODES = Object.freeze({
  // 鉴权 / 授权
  AUTH_FAILED: 'AUTH_FAILED',
  ADMIN_TOKEN_NOT_CONFIGURED: 'ADMIN_TOKEN_NOT_CONFIGURED',
  ADMIN_TOKEN_REQUIRED: 'ADMIN_TOKEN_REQUIRED',
  CLIENT_PATH_DENIED: 'CLIENT_PATH_DENIED',
  PRINCIPAL_CANNOT_SET_AS: 'PRINCIPAL_CANNOT_SET_AS',
  PRINCIPAL_IDENTITY_MISMATCH: 'PRINCIPAL_IDENTITY_MISMATCH',
  PRINCIPAL_CANNOT_SET_AUTHOR: 'PRINCIPAL_CANNOT_SET_AUTHOR',
  SOURCE_REQUIRES_ADMIN: 'SOURCE_REQUIRES_ADMIN',
  WORLDBOOK_WRITE_REQUIRES_ADMIN: 'WORLDBOOK_WRITE_REQUIRES_ADMIN',

  // 传输 / 校验
  INVALID_JSON: 'INVALID_JSON',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  FIELD_REQUIRED: 'FIELD_REQUIRED',
  FIELD_EMPTY: 'FIELD_EMPTY',
  FIELD_TOO_LONG: 'FIELD_TOO_LONG',
  FIELD_TYPE: 'FIELD_TYPE',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  BODY_TOO_LARGE: 'BODY_TOO_LARGE',
  LIMIT_OUT_OF_RANGE: 'LIMIT_OUT_OF_RANGE',

  // 领域
  WORLDBOOK_V2_UNSUPPORTED: 'WORLDBOOK_V2_UNSUPPORTED',
  WORLDBOOK_ENTRY_NOT_FOUND: 'WORLDBOOK_ENTRY_NOT_FOUND',
  WORLDBOOK_BOOK_NOT_FOUND: 'WORLDBOOK_BOOK_NOT_FOUND',
  MEMORY_NOT_FOUND: 'MEMORY_NOT_FOUND',
  MEMORY_KEY_CONFLICT: 'MEMORY_KEY_CONFLICT',
  MEMORY_IMMUTABLE_FIELD: 'MEMORY_IMMUTABLE_FIELD',
  MEMORY_REPLACE_UNCHANGED: 'MEMORY_REPLACE_UNCHANGED',
  SENSITIVITY_BELOW_FLOOR: 'SENSITIVITY_BELOW_FLOOR',
  EXPIRES_INVALID: 'EXPIRES_INVALID',

  // LLM 外联
  LLM_DISABLED: 'LLM_DISABLED',
  LLM_RETENTION_POLICY_MISSING: 'LLM_RETENTION_POLICY_MISSING',
  LLM_RETENTION_POLICY_INVALID: 'LLM_RETENTION_POLICY_INVALID',
  LLM_ENDPOINT_NOT_APPROVED: 'LLM_ENDPOINT_NOT_APPROVED',
  LLM_EGRESS_BLOCKED: 'LLM_EGRESS_BLOCKED',
  LLM_EGRESS_SINK_REQUIRED: 'LLM_EGRESS_SINK_REQUIRED',

  // 内部
  INTERNAL: 'INTERNAL',
});

const DEFAULT_STATUS = Object.freeze({
  [ERROR_CODES.AUTH_FAILED]: 403,
  [ERROR_CODES.ADMIN_TOKEN_NOT_CONFIGURED]: 403,
  [ERROR_CODES.ADMIN_TOKEN_REQUIRED]: 403,
  [ERROR_CODES.CLIENT_PATH_DENIED]: 403,
  [ERROR_CODES.PRINCIPAL_CANNOT_SET_AS]: 403,
  [ERROR_CODES.PRINCIPAL_IDENTITY_MISMATCH]: 403,
  [ERROR_CODES.PRINCIPAL_CANNOT_SET_AUTHOR]: 403,
  [ERROR_CODES.SOURCE_REQUIRES_ADMIN]: 403,
  [ERROR_CODES.WORLDBOOK_WRITE_REQUIRES_ADMIN]: 403,
  [ERROR_CODES.INVALID_JSON]: 400,
  [ERROR_CODES.VALIDATION_FAILED]: 400,
  [ERROR_CODES.FIELD_REQUIRED]: 400,
  [ERROR_CODES.FIELD_EMPTY]: 400,
  [ERROR_CODES.FIELD_TOO_LONG]: 400,
  [ERROR_CODES.FIELD_TYPE]: 400,
  [ERROR_CODES.UNKNOWN_FIELD]: 400,
  [ERROR_CODES.BODY_TOO_LARGE]: 413,
  [ERROR_CODES.LIMIT_OUT_OF_RANGE]: 400,
  [ERROR_CODES.WORLDBOOK_V2_UNSUPPORTED]: 400,
  [ERROR_CODES.WORLDBOOK_ENTRY_NOT_FOUND]: 404,
  [ERROR_CODES.WORLDBOOK_BOOK_NOT_FOUND]: 404,
  [ERROR_CODES.MEMORY_NOT_FOUND]: 404,
  [ERROR_CODES.MEMORY_KEY_CONFLICT]: 409,
  [ERROR_CODES.MEMORY_IMMUTABLE_FIELD]: 400,
  [ERROR_CODES.MEMORY_REPLACE_UNCHANGED]: 400,
  [ERROR_CODES.SENSITIVITY_BELOW_FLOOR]: 400,
  [ERROR_CODES.EXPIRES_INVALID]: 400,
  [ERROR_CODES.LLM_DISABLED]: 503,
  [ERROR_CODES.LLM_RETENTION_POLICY_MISSING]: 500,
  [ERROR_CODES.LLM_RETENTION_POLICY_INVALID]: 500,
  [ERROR_CODES.LLM_ENDPOINT_NOT_APPROVED]: 403,
  [ERROR_CODES.LLM_EGRESS_BLOCKED]: 403,
  // 配置缺失：开启外联却没有可验证的持久审计 sink。属于服务端配置错误，
  // 不是客户端可纠正的输入错误；503 表示“当前配置下不可用”。
  [ERROR_CODES.LLM_EGRESS_SINK_REQUIRED]: 503,
  [ERROR_CODES.INTERNAL]: 500,
});

/**
 * 带机器码的应用错误。HTTP 层只读 code/status，日志可以按 code 聚合。
 *
 * 兼容性：旧代码大量抛 `Object.assign(new Error(msg), { status })`；
 * 那些错误没有 code，mapError 会返回 INTERNAL/VALIDATION_FAILED 兜底。
 */
export class AppError extends Error {
  constructor(code, message, { status, cause, details } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'AppError';
    this.code = code;
    this.status = status ?? DEFAULT_STATUS[code] ?? 500;
    if (details !== undefined) this.details = details;
  }
}

export function appError(code, message, options) {
  return new AppError(code, message, options);
}

export function statusForCode(code) {
  return DEFAULT_STATUS[code] ?? 500;
}

/**
 * 把任意异常归一成 `{ status, code, message }`，不泄露底层 SQL / 路径 / 正文。
 * 优先采纳异常自带的 status/code（显式声明优先于文本猜测）。
 */
export function normalizeError(err) {
  const raw = err?.message || String(err);
  const declaredStatus = Number(err?.status);
  const code = typeof err?.code === 'string' && err.code ? err.code : null;

  if (code && (declaredStatus >= 400 || DEFAULT_STATUS[code])) {
    return {
      status: Number.isFinite(declaredStatus) && declaredStatus >= 400 && declaredStatus < 600
        ? declaredStatus
        : (DEFAULT_STATUS[code] ?? 500),
      code,
      message: raw,
    };
  }
  if (Number.isFinite(declaredStatus) && declaredStatus >= 400 && declaredStatus < 600) {
    return { status: declaredStatus, code: 'HTTP_' + declaredStatus, message: raw };
  }
  if (err?.name === 'ValidationError') {
    return { status: 400, code: ERROR_CODES.VALIDATION_FAILED, message: raw };
  }
  if (/UNIQUE constraint failed/i.test(raw)) {
    return { status: 409, code: ERROR_CODES.MEMORY_KEY_CONFLICT, message: '记录已存在（唯一约束冲突）' };
  }
  if (/^(权限不足|禁止访问|没有权限)/.test(raw)) {
    return { status: 403, code: ERROR_CODES.AUTH_FAILED, message: raw };
  }
  if (/^(未找到|不存在)/.test(raw)) {
    return { status: 404, code: 'NOT_FOUND', message: raw };
  }
  return { status: 500, code: ERROR_CODES.INTERNAL, message: '内部错误' };
}
