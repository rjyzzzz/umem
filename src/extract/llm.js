import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  const envPath = process.env.OPENCODE_GO_KEY_FILE;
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
 * - `UMEM_LLM_ENABLED=0` → 直接抛错，不发送任何内容（离线/敏感环境用）。
 * - `UMEM_LLM_MAX_INPUT_CHARS`（默认 100000）→ 单次发送上限；超限拒绝而不是截断，
 *   因为截断会破坏 evidence 的逐字可溯源。
 *
 * @param {object} [opts]
 * @param {string} [opts.model='deepseek-v4.1-flash']
 * @param {string} [opts.keyPath] 默认自动向上查找 .secrets/opencode-go.key
 * @param {number} [opts.timeoutMs=180000]
 * @param {boolean} [opts.enabled] 默认取 UMEM_LLM_ENABLED（不等于 '0'/'false'）
 * @param {number} [opts.maxInputChars] 默认取 UMEM_LLM_MAX_INPUT_CHARS
 * @returns {LlmFn}
 */
export function createOpenCodeLlm({
  model = 'deepseek-v4.1-flash',
  keyPath = null,
  timeoutMs = 180000,
  enabled = !['0', 'false', 'off'].includes(String(process.env.UMEM_LLM_ENABLED ?? '').toLowerCase()),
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
} = {}) {
  const resolvedKeyPath = keyPath ?? findKeyPath();
  const sessionId = makeSessionId();

  return async function llm(prompt, { system }) {
    if (!enabled) {
      throw new Error('外部 LLM 已禁用（UMEM_LLM_ENABLED=0）：本次不发送任何聊天内容');
    }
    if (typeof prompt === 'string' && prompt.length > maxInputChars) {
      throw new Error(
        `候选窗口过大（${prompt.length} 字符 > 上限 ${maxInputChars}）：拒绝发送到外部模型`
      );
    }

    const key = await readFile(resolvedKeyPath, 'utf8').then((s) => s.trim());
    if (!key) {
      throw new Error(`OpenCode API key is empty: ${resolvedKeyPath}`);
    }

    const body = JSON.stringify({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
      temperature: 0.2,
    });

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
            lastError = new Error(
              `OpenCode LLM HTTP ${status}（可重试，第 ${attempt + 1} 次失败）`
            );
            await sleep(retryDelayMs * 2 ** attempt);
            continue;
          }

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
            lastError = friendly;
            await sleep(retryDelayMs * 2 ** attempt);
            continue;
          }
          // 最后一次尝试仍失败：抛出可读错误，而不是裸的 AbortError
          throw friendly;
        }

        // 其余错误（4xx / 非法 JSON / 空 content / 超限）立即失败，不再重试
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastError ?? new Error('OpenCode LLM request failed after retries');
  };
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

