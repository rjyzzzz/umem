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
} = {}) {
  const resolvedKeyPath = keyPath ?? findKeyPath();
  const sessionId = makeSessionId();
  const endpoint = 'https://opencode.ai/zen/go/v1/chat/completions';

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

    // 5xx / 429 自动重试 3 次，指数退避
    for (let attempt = 0; attempt <= 3; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
        });

        if (!response.ok) {
          const status = response.status;
          const text = await response.text().catch(() => '');
          if ((status >= 500 || status === 429) && attempt < 3) {
            const delay = 1000 * 2 ** attempt;
            await new Promise((r) => setTimeout(r, delay));
            continue;
          }
          throw new Error(`OpenCode LLM HTTP ${status}: ${text.slice(0, 200)}`);
        }

        const data = await response.json().catch((err) => {
          throw new Error(`OpenCode LLM response is not valid JSON: ${err.message}`);
        });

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
        lastError = err;
        if (err.name === 'AbortError') {
          lastError = new Error(`OpenCode LLM request timed out after ${timeoutMs}ms`);
        }
        if (attempt < 3) {
          const delay = 1000 * 2 ** attempt;
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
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

