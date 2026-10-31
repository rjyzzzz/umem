// shared/config —— 唯一配置解析器（计划书 §24.6）。
//
// 优先级固定：CLI 参数 > 环境变量 > 配置文件 > 默认值。
// 其它层不得各自读 env；需要配置时由入口层调用这里，把解析结果传下去。
//
// 本文件是 L0 叶子层；它是唯一允许直接访问 process.env 的 shared 模块
// （arch-guard 的 no-direct-env 对 src/shared/config/ 豁免）。
import fs from 'node:fs';

/** @param {{cli?:any, env?:any, file?:any, defaultValue?:any}} p */
export function resolveValue({ cli, env, file, defaultValue } = {}) {
  if (cli !== undefined && cli !== null && cli !== '') return { value: cli, source: 'cli' };
  if (env !== undefined && env !== null && env !== '') return { value: env, source: 'env' };
  if (file !== undefined && file !== null && file !== '') return { value: file, source: 'file' };
  return { value: defaultValue, source: 'default' };
}

export function loadConfigFile(filePath) {
  if (!filePath) return {};
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function bool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'on', 'yes'].includes(String(value).trim().toLowerCase());
}

function number(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function clientTokens(value) {
  if (value === undefined || value === null || value === '') return [];
  let parsed;
  try {
    parsed = typeof value === 'string' ? JSON.parse(value) : value;
  } catch {
    throw new Error('UMEM_CLIENT_TOKENS must be valid JSON');
  }
  if (!Array.isArray(parsed)) throw new Error('UMEM_CLIENT_TOKENS must be a JSON array');
  return parsed.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`UMEM_CLIENT_TOKENS[${index}] must be an object`);
    }
    const token = typeof entry.token === 'string' ? entry.token.trim() : '';
    const as = typeof entry.as === 'string' ? entry.as.trim() : '';
    if (!token || !as) throw new Error(`UMEM_CLIENT_TOKENS[${index}] requires token and as`);
    return { token, as };
  });
}

/**
 * 解析 umem 入口配置。返回值同时带 `sources`，供 `config show` / 启动日志核对。
 *
 * @param {{env?:object, cli?:object, file?:object}} p
 */
export function resolveUmemConfig({ env = process.env, cli = {}, file = {} } = {}) {
  const sources = {};
  const pick = (name, cliValue, envValue, fileValue, defaultValue) => {
    const resolved = resolveValue({ cli: cliValue, env: envValue, file: fileValue, defaultValue });
    sources[name] = resolved.source;
    return resolved.value;
  };

  const umem = file.umem ?? {};
  const llm = file.llm ?? {};
  const onebot = file.onebot ?? {};

  const config = {
    dbPath: pick('dbPath', cli.db, env.UMEM_DB, umem.dbPath, null),
    tokenPath: pick('tokenPath', cli.token, env.UMEM_TOKEN, umem.tokenPath, null),
    adminToken: pick('adminToken', undefined, env.UMEM_ADMIN_TOKEN, undefined, null),
    clientToken: pick('clientToken', undefined, env.UMEM_CLIENT_TOKEN, undefined, null),
    clientAs: pick('clientAs', undefined, env.UMEM_CLIENT_AS, undefined, null),
    clientTokens: clientTokens(env.UMEM_CLIENT_TOKENS),
    migrateDir: pick('migrateDir', cli.migrateDir, env.UMEM_MIGRATE_DIR, umem.migrateDir, null),
    retentionMode: pick('retentionMode', undefined, env.UMEM_RETENTION_MODE, umem.retentionMode, 'archive'),
    worldbookWrite: pick('worldbookWrite', undefined, env.UMEM_WORLDBOOK_WRITE, umem.worldbookWrite, 'admin'),
    llm: {
      enabled: bool(pick('llm.enabled', undefined, env.UMEM_LLM_ENABLED, llm.enabled, false)),
      endpoint: pick('llm.endpoint', undefined, env.UMEM_LLM_ENDPOINT, llm.endpoint, 'https://opencode.ai/zen/go/v1/chat/completions'),
      keyFile: pick('llm.keyFile', undefined, env.UMEM_LLM_KEY_FILE, llm.keyFile, null),
      maxInputChars: number(pick('llm.maxInputChars', undefined, env.UMEM_LLM_MAX_INPUT_CHARS, llm.maxInputChars, 100_000), 100_000),
      maxResponseBytes: number(pick('llm.maxResponseBytes', undefined, env.UMEM_LLM_MAX_RESPONSE_BYTES, llm.maxResponseBytes, 1024 * 1024), 1024 * 1024),
      retentionPolicy: pick('llm.retentionPolicy', undefined, env.UMEM_LLM_RETENTION_POLICY, llm.retentionPolicy, null),
    },
    onebot: {
      httpUrl: pick('onebot.httpUrl', cli.onebotHttp, env.UMEM_ONEBOT_HTTP, onebot.httpUrl, 'http://127.0.0.1:3000'),
      wsUrl: pick('onebot.wsUrl', cli.onebotWs, env.UMEM_ONEBOT_WS, onebot.wsUrl, 'ws://127.0.0.1:3001'),
      accessToken: pick('onebot.accessToken', undefined, env.UMEM_ONEBOT_TOKEN, onebot.accessToken, null),
      timeoutMs: number(pick('onebot.timeoutMs', undefined, env.UMEM_ONEBOT_TIMEOUT_MS, onebot.timeoutMs, 15000), 15000),
      maxBodyBytes: number(pick('onebot.maxBodyBytes', undefined, env.UMEM_ONEBOT_MAX_BODY, onebot.maxBodyBytes, 1 << 20), 1 << 20),
      maxResponseBytes: number(pick('onebot.maxResponseBytes', undefined, env.UMEM_ONEBOT_MAX_RESPONSE, onebot.maxResponseBytes, 4 << 20), 4 << 20),
    },
    sources,
  };
  return config;
}
