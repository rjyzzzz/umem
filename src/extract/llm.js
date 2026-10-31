import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError, ERROR_CODES } from '../shared/errors/index.js';
import {
  assertEndpointApproved,
  buildLlmPayload,
  createFileEgressAudit,
  egressRecord,
  retentionPolicyFromEnv,
  validateRetentionPolicy,
} from '../shared/egress/index.js';
import { createSqliteEgressAudit } from '../shared/egress/sqliteAudit.js';

/**
 * @typedef {(prompt:string, opts:{system:string}) => Promise<string>} LlmFn
 */

/**
 * 生成一个可追踪的 session id。
 * 不依赖 crypto.randomUUID()，避免旧版本兼容性问题；简单高熵即可。
 * @returns {string}
 */
function makeSessionId() {
  const parts = [];
  for (let i = 0; i < 4; i += 1) {
    parts.push(Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0'));
  }
  return parts.join('-');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 只有显式 1/true/on 才算开启；缺省、0、false、off 一律关闭（默认 off）。 */
export function parseEnabled(value) {
  return ['1', 'true', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

/**
 * 把三类审计入参统一成 `{ beginAttempt, finishAttempt }`：
 * - 函数：旧版 JSONL/回调（只在发送前调用，没有结果回填）；
 * - 对象：SQLite sink（发送前 INSERT，结束后 UPDATE 结果）；
 * - null：不审计。
 */
function normalizeAuditSink(auditEgress) {
  if (!auditEgress) return null;
  if (typeof auditEgress === 'function') {
    return {
      // 旧式回调只能证明“调用方想记一条”，不能证明落盘；默认视为非持久，
      // 只在显式开发/测试开关打开时允许。
      kind: 'callback',
      persistent: false,
      beginAttempt: (record) => {
        auditEgress(record);
        return null;
      },
      finishAttempt: () => {},
      close: () => {},
    };
  }
  if (typeof auditEgress.beginAttempt === 'function') {
    return {
      // 显式传入的 sink 对象按持久审计协议对待（SQLite sink 会标记 kind/persistent）。
      // 若调用方明确标了 persistent:false，则仍要求开发/测试开关。
      kind: auditEgress.kind ?? 'custom',
      persistent: auditEgress.persistent !== false,
      beginAttempt: (record) => auditEgress.beginAttempt(record),
      finishAttempt: (handle, result) => auditEgress.finishAttempt?.(handle, result),
      close: () => auditEgress.close?.(),
    };
  }
  throw new AppError(
    ERROR_CODES.LLM_EGRESS_BLOCKED,
    'llm_egress 审计器缺少 beginAttempt：拒绝在不具备持久审计的情况下发送'
  );
}

/**
 * 开启外联时的硬门槛：必须有可验证的持久 sink。
 *
 * - 未配置任何 sink（或显式 `auditEgress: null`）→ `LLM_EGRESS_SINK_REQUIRED`；
 * - JSONL / 旧式回调属于“非持久” sink，只有显式开发测试开关
 *   （`allowUnverifiedAudit` 或 `UMEM_LLM_EGRESS_ALLOW_JSONL=1`）才允许；
 * - 默认关闭（`enabled:false`）不调用本函数，保持纯 no-egress。
 */
function assertPersistentAuditSink(auditSink, allowUnverifiedAudit) {
  if (!auditSink) {
    throw new AppError(
      ERROR_CODES.LLM_EGRESS_SINK_REQUIRED,
      '外部 LLM 已开启，但没有可验证的持久 llm_egress sink；'
        + '至少配置 UMEM_LLM_EGRESS_DB（SQLite），否则拒绝创建客户端'
    );
  }
  if (!auditSink.persistent && !allowUnverifiedAudit) {
    throw new AppError(
      ERROR_CODES.LLM_EGRESS_SINK_REQUIRED,
      '外部 LLM 已开启，但当前 llm_egress sink 不可验证（JSONL/回调仅限显式开发测试）；'
        + '请配置 UMEM_LLM_EGRESS_DB，或显式设置 UMEM_LLM_EGRESS_ALLOW_JSONL=1'
    );
  }
  return auditSink;
}

/**
 * 审计优先级：显式入参 > `UMEM_LLM_EGRESS_DB`（SQLite 持久）> `UMEM_LLM_EGRESS_LOG`（JSONL）> 无。
 * 显式传 null 表示调用方明确不要审计；开启外联时“无审计”会被
 * `assertPersistentAuditSink()` 拒绝（`LLM_EGRESS_SINK_REQUIRED`）。
 * 未传时才读取 env。
 */
function resolveAuditSink(auditEgress) {
  if (auditEgress === null) return null; // 显式关闭
  if (auditEgress !== undefined) return normalizeAuditSink(auditEgress);
  if (process.env.UMEM_LLM_EGRESS_DB) {
    try {
      return normalizeAuditSink(createSqliteEgressAudit(process.env.UMEM_LLM_EGRESS_DB));
    } catch (auditError) {
      throw new AppError(
        ERROR_CODES.LLM_EGRESS_BLOCKED,
        `llm_egress SQLite 审计库不可用，拒绝创建客户端：${auditError?.message ?? 'unknown'}`
      );
    }
  }
  if (process.env.UMEM_LLM_EGRESS_LOG) {
    return normalizeAuditSink(createFileEgressAudit(process.env.UMEM_LLM_EGRESS_LOG));
  }
  return null;
}

/** 错误码：只保留机器可读分类，不把可能含正文的 message 写进审计。 */
function auditErrorCode(err) {
  if (typeof err?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(err.code)) return err.code;
  if (err?.name === 'AbortError') return 'TIMEOUT';
  if (err?.name === 'TypeError') return 'NETWORK_ERROR';
  return 'ERROR';
}

/** 错误摘要：HTTP 状态 / 网络分类；绝不拼接原始错误正文。 */
function auditErrorSummary(err) {
  const code = auditErrorCode(err);
  const match = String(err?.message ?? '').match(/\bHTTP\s+(\d{3})\b/);
  if (match) return `HTTP_${match[1]}`;
  return code;
}

/**
 * 读取响应体，带字节上限（防止上游返回超大 JSON 把内存吃光）。
 * 先看 Content-Length，再按实际累计字节数兜底。
 */
async function readLimited(response, limitBytes) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > limitBytes) {
      throw new Error(`OpenCode LLM 响应体过大（超过 ${limitBytes} 字节）`);
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const len = value?.byteLength ?? value?.length ?? 0;
      total += len;
      if (total > limitBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`OpenCode LLM 响应体过大（超过 ${limitBytes} 字节）`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock?.(); } catch { /* ignore */ }
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * ★ 向上查找 `.secrets/opencode-go.key`。
 *
 * 为什么不用 `resolve(process.cwd(), ...)`：模块可能从任意 cwd 被调用
 * （实测踩到：cwd 是 src/extract 时，会去找 src/extract/.secrets/... 而失败）。
 * 本机 key 在 `D:\dsh\.secrets\opencode-go.key`，而模块在
 * `D:\dsh\微信桥接\src\extract\`，所以要往上找 3 层。
 * 这里从「模块所在目录」和 cwd 同时向上搜，找到第一个存在的就用。
 */
function findKeyPath() {
  // `UMEM_LLM_KEY_FILE` is the public umem configuration name. Keep the
  // historical OpenCode-specific variable as a fallback for existing deploys.
  const envPath = process.env.UMEM_LLM_KEY_FILE || process.env.OPENCODE_GO_KEY_FILE;
  if (envPath) return envPath;

  const starts = [dirname(fileURLToPath(import.meta.url)), process.cwd()];
  for (const start of starts) {
    let dir = start;
    for (let i = 0; i < 6; i++) {
      const candidate = join(dir, '.secrets', 'opencode-go.key');
      if (existsSync(candidate)) return candidate;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  // 找不到也返回一个合理默认值，让错误信息可读
  return join(process.cwd(), '.secrets', 'opencode-go.key');
}

/**
 * 用 OpenCode Go 的后端；测试不用它，生产用它。
 *
 * 数据边界（部署硬化）：
 * - **默认关闭**：`UMEM_LLM_ENABLED` 只有显式 `1/true/on` 才开启；未开启时直接抛出
 *   `LLM_DISABLED`，不读 key、不建立连接。
 * - 开启必须同时提供 `retentionPolicy`（provider/endpointHost/retentionDays/trainingUse/
 *   approvedBy/policyId），缺失或非法 → 工厂创建即失败（`LLM_RETENTION_POLICY_*`）。
 * - endpoint host 必须与 policy.endpointHost 精确匹配（`LLM_ENDPOINT_NOT_APPROVED`）。
 * - **持久审计是开启前提**：开启外联时必须存在可验证的持久 `llm_egress` sink
 *   （至少 `UMEM_LLM_EGRESS_DB`）。没有 → 创建即 `LLM_EGRESS_SINK_REQUIRED`，
 *   0 次网络请求、不读 key。JSONL/旧式回调只有在显式开发测试开关
 *   （`UMEM_LLM_EGRESS_ALLOW_JSONL=1` 或 `allowUnverifiedAudit:true`）下才允许。
 * - 每次尝试发送前写一条 `llm_egress` 审计（policyId/policyHash/inputSha256/attempt），
 *   审计失败则阻止发送（`LLM_EGRESS_BLOCKED`）；审计不含正文。
 * - `UMEM_LLM_MAX_INPUT_CHARS`（默认 100000）→ 单次发送上限；超限拒绝而不是截断。
 *
 * @param {object} [opts]
 * @param {string} [opts.model='deepseek-v4.1-flash']
 * @param {string} [opts.keyPath] 默认自动向上查找 .secrets/opencode-go.key
 * @param {number} [opts.timeoutMs=180000]
 * @param {boolean} [opts.enabled] 默认取 UMEM_LLM_ENABLED（默认 false）
 * @param {number} [opts.maxInputChars] 默认取 UMEM_LLM_MAX_INPUT_CHARS
 * @param {object} [opts.retentionPolicy] 默认取 UMEM_LLM_RETENTION_POLICY（JSON）
 * @param {((record:object)=>void)|{beginAttempt:Function,finishAttempt?:Function}|null} [opts.auditEgress]
 *   默认：`UMEM_LLM_EGRESS_DB`（SQLite，发送前 INSERT + 结果 UPDATE）>
 *   `UMEM_LLM_EGRESS_LOG`（JSONL，仅发送前）> 无审计。显式传 null 表示关闭审计；
 *   开启外联时“无审计”会被拒绝。
 * @param {boolean} [opts.allowUnverifiedAudit] 显式允许 JSONL/回调等非持久 sink，
 *   仅供开发测试；默认取 `UMEM_LLM_EGRESS_ALLOW_JSONL`（默认 false）。
 * @returns {LlmFn}
 */
export function createOpenCodeLlm({
  model = 'deepseek-v4.1-flash',
  keyPath = null,
  timeoutMs = 180000,
  enabled = parseEnabled(process.env.UMEM_LLM_ENABLED),
  maxInputChars = Number(process.env.UMEM_LLM_MAX_INPUT_CHARS) > 0
    ? Number(process.env.UMEM_LLM_MAX_INPUT_CHARS)
    : 100_000,
  maxResponseBytes = Number(process.env.UMEM_LLM_MAX_RESPONSE_BYTES) > 0
    ? Number(process.env.UMEM_LLM_MAX_RESPONSE_BYTES)
    : 1024 * 1024,
  // 只对 429 / 5xx / 网络错误重试；4xx、非法 JSON、空 content 一律直接失败
  maxRetries = 2,
  retryDelayMs = 1000,
  endpoint = process.env.UMEM_LLM_ENDPOINT || 'https://opencode.ai/zen/go/v1/chat/completions',
  retentionPolicy,
  auditEgress = undefined,
  allowUnverifiedAudit = parseEnabled(process.env.UMEM_LLM_EGRESS_ALLOW_JSONL),
} = {}) {
  const resolvedKeyPath = keyPath ?? findKeyPath();
  const sessionId = makeSessionId();

  // ★ 默认关闭：关闭时连 policy / 审计 sink 都不要求，更不读取 key；
  //   也不打开/创建任何审计文件，保持真正的 no-egress。
  //   开启时必须在创建阶段就拿到完整 policy 与持久 sink（fail-fast）。
  let policy = null;
  let auditSink = null;
  if (enabled) {
    const rawPolicy = retentionPolicy === undefined
      ? retentionPolicyFromEnv(process.env)
      : retentionPolicy;
    if (!rawPolicy) {
      throw new AppError(
        ERROR_CODES.LLM_RETENTION_POLICY_MISSING,
        '外部 LLM 已开启，但缺少 retentionPolicy；拒绝创建客户端'
      );
    }
    policy = validateRetentionPolicy(rawPolicy);
    assertEndpointApproved(endpoint, policy);
    auditSink = assertPersistentAuditSink(
      resolveAuditSink(auditEgress),
      allowUnverifiedAudit
    );
  }

  const llmFn = async function llm(prompt, { system } = {}) {
    if (!enabled) {
      throw new AppError(ERROR_CODES.LLM_DISABLED, '外部 LLM 已禁用（默认 off）：本次不发送任何聊天内容');
    }
    // 防御性二次检查：即使创建后 sink 被替换/清空，也绝不在无持久审计时发请求。
    assertPersistentAuditSink(auditSink, allowUnverifiedAudit);
    if (typeof prompt === 'string' && prompt.length > maxInputChars) {
      throw new Error(
        `候选窗口过大（${prompt.length} 字符 > 上限 ${maxInputChars}）：拒绝发送到外部模型`
      );
    }

    const key = await readFile(resolvedKeyPath, 'utf8').then((s) => s.trim());
    if (!key) {
      throw new Error(`OpenCode API key is empty: ${resolvedKeyPath}`);
    }

    const endpointHost = assertEndpointApproved(endpoint, policy);
    const body = JSON.stringify(buildLlmPayload({ model, system, prompt }));

    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
      'x-opencode-session': sessionId,
      'user-agent': 'dsh-agent/1.0',
    };

    let lastError;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let finalized = false;
      let auditHandle = null;

      /**
       * 回填本次尝试的结果。只在 pre-send 审计已成功之后调用。
       * 结果审计失败同样按 LLM_EGRESS_BLOCKED 处理：不能留下“发了但结果不可查”的状态。
       */
      const finishAudit = (outcome, errorCode = null, errorSummary = null) => {
        if (finalized) return;
        finalized = true;
        if (!auditSink) return;
        try {
          auditSink.finishAttempt(auditHandle, { outcome, errorCode, errorSummary });
        } catch (auditError) {
          throw new AppError(
            ERROR_CODES.LLM_EGRESS_BLOCKED,
            `llm_egress 结果审计失败，已中止后续发送：${auditError?.message ?? 'unknown'}`
          );
        }
      };

      // ★ 先审计再发送：没有持久审计记录就不允许数据出境。
      //   SQLite sink 在这里 INSERT outcome='attempt'，写失败 → 直接阻断。
      try {
        auditHandle = auditSink
          ? auditSink.beginAttempt(egressRecord({
              policy,
              input: `${system}\u0000${prompt}`,
              attempt,
              endpointHost,
            }))
          : null;
      } catch (auditError) {
        throw new AppError(
          ERROR_CODES.LLM_EGRESS_BLOCKED,
          `llm_egress 审计失败，已阻止发送：${auditError?.message ?? 'unknown'}`
        );
      }

      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
        });

        // ── 非 2xx ──────────────────────────────────────────────
        // 只有 429 / 5xx 退避重试；4xx（含 401/403）直接失败，绝不重试。
        if (!response.ok) {
          const status = response.status;
          // ★ 只统计响应字节数作为最小诊断信息，【绝不】把供应商错误正文放进错误消息：
          //   错误体可能回显用户 prompt / 聊天内容，一旦进入错误日志就是一次泄露。
          const bodyBytes = await readLimited(response, 2048)
            .then((text) => Buffer.byteLength(text, 'utf8'))
            .catch(() => 0);
          const retryable = status === 429 || status >= 500;

          if (retryable && attempt < maxRetries) {
            finishAudit('retry', `HTTP_${status}`, `HTTP_${status}`);
            lastError = new Error(
              `OpenCode LLM HTTP ${status}（可重试，第 ${attempt + 1} 次失败）`
            );
            await sleep(retryDelayMs * 2 ** attempt);
            continue;
          }

          finishAudit('failure', `HTTP_${status}`, `HTTP_${status}`);
          throw new Error(
            retryable
              ? `OpenCode LLM HTTP ${status}（已重试 ${maxRetries} 次仍失败，响应 ${bodyBytes} 字节）`
              : `OpenCode LLM HTTP ${status}（未重试，响应 ${bodyBytes} 字节；错误正文不对外展示）`
          );
        }

        // ── 响应体上限：先看 Content-Length，再累计实际字节 ──────
        const declared = Number(response.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > maxResponseBytes) {
          throw new Error(`OpenCode LLM 响应体过大（Content-Length ${declared} > ${maxResponseBytes}）`);
        }
        const text = await readLimited(response, maxResponseBytes);

        let data;
        try {
          data = JSON.parse(text);
        } catch {
          // 非法 JSON 不重试：上游已经回了一个完整响应，再试也是浪费额度
          throw new Error('OpenCode LLM response is not valid JSON');
        }

        const choice = data?.choices?.[0]?.message;
        const content = choice?.content;

        // 合规要求：key 不打印；这里 content 为空但要防 reasoning_content 陷阱
        if (content === null || content === undefined || content === '') {
          if (choice?.reasoning_content) {
            throw new Error('OpenCode LLM returned reasoning_content but no content; refusing to use reasoning as answer');
          }
          throw new Error('OpenCode LLM returned empty content');
        }

        finishAudit('success');
        return String(content);
      } catch (err) {
        const isTimeout = err?.name === 'AbortError';
        // 明确的网络错误：fetch 失败（TypeError / cause）、连接被重置等
        const isNetwork =
          !isTimeout &&
          (err?.name === 'TypeError' ||
            err?.code === 'ECONNRESET' ||
            err?.code === 'ECONNREFUSED' ||
            err?.code === 'ETIMEDOUT' ||
            Boolean(err?.cause));

        if (isTimeout || isNetwork) {
          const friendly = isTimeout
            ? new Error(`OpenCode LLM request timed out after ${timeoutMs}ms`)
            : new Error(`OpenCode LLM network error: ${err?.message ?? 'unknown'}`);
          if (attempt < maxRetries) {
            finishAudit('retry', auditErrorCode(err), auditErrorSummary(err));
            lastError = friendly;
            await sleep(retryDelayMs * 2 ** attempt);
            continue;
          }
          finishAudit('failure', auditErrorCode(err), auditErrorSummary(err));
          // 最后一次尝试仍失败：抛出可读错误，而不是裸的 AbortError
          throw friendly;
        }

        // 其余错误（4xx / 非法 JSON / 空 content / 超限）立即失败，不再重试
        finishAudit('failure', auditErrorCode(err), auditErrorSummary(err));
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastError ?? new Error('OpenCode LLM request failed after retries');
  };

  /**
   * 释放工厂持有的审计资源（例如 env 指定的 SQLite 连接）。
   * 不调用也不影响发送；测试/长期进程可在结束时显式关闭，避免 Windows 上
   * 临时文件被占用无法删除。
   */
  llmFn.close = () => {
    try { auditSink?.close?.(); } catch { /* already closed */ }
  };
  return llmFn;
}

/**
 * 桩：返回固定响应，供测试与烟测。
 * @param {string|string[]|((prompt:string, opts:{system:string}) => string|Promise<string>)} responses
 * @returns {LlmFn}
 */
export function createStubLlm(responses) {
  let callCount = 0;

  return async function stubLlm(prompt, opts) {
    callCount += 1;

    if (typeof responses === 'function') {
      const result = responses(prompt, opts);
      return Promise.resolve(result).then(String);
    }

    if (Array.isArray(responses)) {
      const idx = Math.min(callCount - 1, responses.length - 1);
      return String(responses[idx] ?? '');
    }

    return String(responses ?? '');
  };
}

