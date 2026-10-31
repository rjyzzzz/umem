import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, realpathSync } from 'node:fs';
import { dirname, resolve, basename, relative, isAbsolute } from 'node:path';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { UnifiedMemory } from './service.js';
import { migrateFromSocialV2 } from './migrate.js';
import { authorizeAdminRequest, clientAllowed } from './http/authz.js';
import { ERROR_CODES, normalizeError } from '../shared/errors/index.js';
import { resolveUmemConfig } from '../shared/config/index.js';
import {
  LIMITS,
  validateBool,
  validateGrantInput,
  validateIdentity,
  validateInt,
  validateLimit,
  validateMemoryInput,
  validateMemoryPatchInput,
  validateMemoryReplaceInput,
  validatePersonInput,
  validateString,
  validateStringArray,
  validateObject,
  validateWorldBookBookInput,
  validateWorldBookInput,
} from './validate.js';

const VERSION = '1.0.0';

// 读取或创建 API token，文件权限 0600
function loadOrCreateToken(tokenPath) {
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, 'utf8').trim();
    // ★ 空 / 仅空白的 token 文件会让 `provided === token` 在缺 Authorization 头时
    //   恒成立（'' === ''）—— 认证完全失效。绝不返回空串，为空就重新生成。
    if (existing) {
      warnIfTokenTooPermissive(tokenPath);
      return existing;
    }
  }
  const dir = dirname(tokenPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const token = randomBytes(32).toString('base64url');
  writeFileSync(tokenPath, token, { mode: 0o600 });
  return token;
}

/**
 * 已有 token 文件不会重新创建，所以权限也要复核一次。
 *
 * Windows 下 mode 语义基本不生效（权限由 ACL 决定），因此只在 POSIX 上检查；
 * 警告里只输出路径与权限位，绝不输出 token 本身。
 */
function warnIfTokenTooPermissive(tokenPath) {
  if (process.platform === 'win32') return;
  try {
    const mode = statSync(tokenPath).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      console.warn(
        `[umem] 警告：token 文件权限过宽（${mode.toString(8)}）：${tokenPath}，建议 chmod 600`
      );
    }
  } catch {
    // 权限探测失败不影响启动
  }
}

/**
 * 定长比较两个 token。
 *
 * 为什么要摘要后再比：直接 `a === b` 会在第一个不同字符处短路，
 * 让本机进程可以通过响应时间逐字节猜 token。先各自 SHA-256 成定长再 timingSafeEqual，
 * 既消除长度差异，也消除前缀差异。
 */
function tokenMatches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (provided === '' || expected === '') return false;
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

// 兼容旧导出：白名单实现已搬到 http/authz.js。
export { clientAllowed };

function httpFail(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

/**
 * 解析并校验 social-v2 迁移文件路径。
 *
 * 旧实现只检查 basename —— 持有管理令牌就能让它读任意目录下的同名文件。
 * 现在要求：
 * 1. 必须是已存在的普通文件（不是目录/设备）；
 * 2. basename 必须是 social-v2.json；
 * 3. **真实路径**（realpath，解析符号链接后）必须位于允许的迁移目录内
 *    —— 目录外路径、路径穿越、指向目录外的符号链接全部拒绝。
 *
 * @param {string} rawPath 调用方给的路径
 * @param {string[]} allowedDirs 允许的目录（真实路径会再解析一次）
 * @returns {string} 校验后的真实文件路径
 */
export function resolveMigrationPath(rawPath, allowedDirs = []) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw httpFail(400, 'path 必须是字符串');
  }

  let realFile;
  try {
    realFile = realpathSync(resolve(rawPath));
  } catch {
    throw httpFail(403, 'path 指向的文件不存在或不可读取');
  }

  if (basename(realFile).toLowerCase() !== 'social-v2.json') {
    throw httpFail(403, 'path 只允许指向 social-v2.json');
  }

  let stat;
  try {
    stat = statSync(realFile);
  } catch {
    throw httpFail(403, 'path 指向的文件不可读取');
  }
  if (!stat.isFile()) {
    throw httpFail(403, 'path 必须是普通文件');
  }

  const inside = (Array.isArray(allowedDirs) ? allowedDirs : [])
    .filter(Boolean)
    .some((dir) => {
      let realDir;
      try {
        realDir = realpathSync(dir);
      } catch {
        return false;
      }
      const rel = relative(realDir, realFile);
      return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
    });

  if (!inside) {
    throw httpFail(
      403,
      'path 必须位于允许的迁移目录内（默认数据库目录，可用 UMEM_MIGRATE_DIR 追加）'
    );
  }

  return realFile;
}

// 统一 JSON 响应
function sendJson(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(obj));
}

// 请求体上限：本地服务也要挡，否则超大 body 能把进程内存吃光
const MAX_BODY_BYTES = 1 << 20; // 1 MiB
const MAX_MEMORY_TEXT = 64 * 1024; // 单条记忆正文上限
const DEFAULT_DB_PATH = resolve(process.cwd(), 'state', 'umem.db');
const DEFAULT_TOKEN_PATH = resolve(process.cwd(), 'state', 'umem-token');
const REQUEST_TIMEOUT_MS = 30_000;
const HEADERS_TIMEOUT_MS = 10_000;
const KEEP_ALIVE_TIMEOUT_MS = 5_000;

// 读取 POST JSON body
async function readRawBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw { status: 413, message: '请求体过大' };
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw { status: 400, message: '无效的 JSON 请求体' };
  }
}

// 根据错误信息映射 HTTP 状态码 + 机器可读 code。
// 具体规则集中在 src/shared/errors/index.js，入口层只做转发。
export function mapError(err) {
  return normalizeError(err);
}

export function startServer({ port = 3110, dbPath, tokenPath, now, affinity, adminToken, clientToken, clientAs, clientTokens, worldbookWrite } = {}) {
  // ★ 唯一配置解析器：CLI 参数 > 环境变量 > 配置文件 > 默认值。
  const config = resolveUmemConfig({ env: process.env });
  const resolvedDbPath = dbPath || config.dbPath || DEFAULT_DB_PATH;
  const resolvedTokenPath = tokenPath || config.tokenPath || DEFAULT_TOKEN_PATH;
  const token = loadOrCreateToken(resolvedTokenPath);

  // ★ 可选的管理令牌（UMEM_ADMIN_TOKEN）。
  //   配置后：管理类接口（人员 / 迁移 / 审计 / worldbook book CRUD）必须用管理令牌；
  //   不配置：admin-only 接口 fail-closed（403 ADMIN_TOKEN_NOT_CONFIGURED）。
  //   ★ 主令牌【不会】自动升级为 admin；它只保留 service 身份（普通读写照常）。
  const configuredAdminToken =
    (typeof adminToken === 'string' && adminToken.trim()) ||
    config.adminToken ||
    null;
  const resolvedAdminToken = configuredAdminToken;
  const adminConfigured = resolvedAdminToken !== null;
  // 世界书写默认 admin-only；只有显式 UMEM_WORLDBOOK_WRITE=main 才进入过渡期兼容。
  const resolvedWorldbookWrite = String(
    (typeof worldbookWrite === 'string' && worldbookWrite.trim()) || config.worldbookWrite || 'admin'
  ).toLowerCase();
  const worldbookWriteMain = resolvedWorldbookWrite === 'main';
  if (worldbookWriteMain) {
    console.warn('[umem] UMEM_WORLDBOOK_WRITE=main：service 令牌可写世界书（过渡期兼容，已记录审计）');
  }

  // ★ 可选的【普通调用方令牌】（UMEM_CLIENT_TOKEN + UMEM_CLIENT_AS）。
  //   语义：这类调用方是「用户身份」，不允许通过 as/actor/source 指定自己的身份。
  //   服务端把身份固定成 UMEM_CLIENT_AS（按库里该人的权限裁剪可见性），
  //   于是「拿着普通令牌冒充 owner」直接 403。
  //   主令牌 = 服务身份（本机可信桥接），保留注入真实说话人的能力。
  const configuredClientTokens = Array.isArray(clientTokens)
    ? clientTokens
    : config.clientTokens;
  if (!Array.isArray(configuredClientTokens) || configuredClientTokens.some((principal) => (
    !principal
    || typeof principal.token !== 'string'
    || !principal.token.trim()
    || typeof principal.as !== 'string'
    || !principal.as.trim()
  ))) {
    throw new Error('clientTokens 必须是包含 token/as 字符串的数组');
  }
  const clientPrincipals = [
    ...configuredClientTokens,
    ...((typeof clientToken === 'string' && clientToken.trim()) || config.clientToken
      ? [{
          token: (typeof clientToken === 'string' && clientToken.trim()) || config.clientToken,
          as: (typeof clientAs === 'string' && clientAs.trim()) || config.clientAs,
        }]
      : []),
  ];
  if (clientPrincipals.some((principal) => !principal?.token || !principal?.as)) {
    throw new Error('配置了 UMEM_CLIENT_TOKEN 时必须同时配置 UMEM_CLIENT_AS（普通令牌绑定的身份）');
  }

  // 迁移文件允许目录：数据库所在目录 + 可选 UMEM_MIGRATE_DIR。
  // 真实路径解析与符号链接检查在 resolveMigrationPath() 里做。
  const migrateDirs = [];
  if (resolvedDbPath) migrateDirs.push(dirname(resolve(String(resolvedDbPath))));
  if (config.migrateDir) migrateDirs.push(resolve(config.migrateDir));
  const svc = new UnifiedMemory({ dbPath: resolvedDbPath, now, affinity });
  // ★ 必须在这里建表。schema.sql 全是 IF NOT EXISTS，重复调用安全。
  //   漏了这步的话，指向全新 dbPath 起服务会全线 500（no such table: person）——
  //   生产一直没暴露，只因我总是先手动跑过 cli.js init。冒烟测试抓到的。
  svc.init();

  // 没配管理令牌时明确告知：admin-only 接口已禁用（主令牌不会升级为 admin）。
  if (!adminConfigured) {
    console.warn('[umem] admin token not configured: admin-only endpoints disabled');
  }

  async function handler(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const path = url.pathname;

    try {
      // ── 健康检查（免鉴权）──────────────────────────────────────────
      // ★ 只回答「活着吗」和版本号。
      //   以前这里返回 stats（记忆条数、按 kind 分布）与好感度分布，等于告诉本机任何进程
      //   「哪个会话有多少人、关系温度怎么分布」—— 这些是业务情报，不是健康状态。
      //   要看统计请走鉴权的 /api/stats。
      if (req.method === 'GET' && path === '/health') {
        return sendJson(res, 200, {
          ok: true,
          version: VERSION,
          adminTokenConfigured: adminConfigured,
        });
      }

      // 鉴权
      const authHeader = req.headers.authorization || '';
      const provided = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const isMainToken = tokenMatches(provided, token);
      const isAdminToken = resolvedAdminToken ? tokenMatches(provided, resolvedAdminToken) : false;
      const clientPrincipal = clientPrincipals.find((principal) => tokenMatches(provided, principal.token));
      const isClientToken = Boolean(clientPrincipal);
      const resolvedClientAs = clientPrincipal?.as ?? null;
      if (!isMainToken && !isAdminToken && !isClientToken) {
        return sendJson(res, 403, { ok: false, code: ERROR_CODES.AUTH_FAILED, error: '鉴权失败' });
      }
      // 管理接口：未配置 admin token → fail-closed；配置后只认 admin token。
      // 主令牌（service）不会自动升级为 admin。
      const adminDecision = authorizeAdminRequest({
        pathname: path,
        isAdminToken,
        isClientToken,
        isMainToken,
        adminConfigured,
        worldbookWriteMain,
      });
      if (!adminDecision.allowed) {
        return sendJson(res, adminDecision.status, {
          ok: false,
          code: adminDecision.code,
          error: adminDecision.message,
        });
      }
      if (adminDecision.via === 'compat-main') {
        svc.store.audit({
          actor: 'service',
          action: 'worldbook-compat-main-write',
          target: path,
          detail: {
            path,
            tokenFingerprint8: createHash('sha256').update(provided).digest('hex').slice(0, 8),
          },
        });
      }

      // ★ 普通令牌的资源白名单：只允许「自己的身份 + 受 ACL 约束的读写」。
      if (isClientToken && !clientAllowed(req.method, path, url, resolvedClientAs)) {
        return sendJson(res, 403, {
          ok: false,
          code: ERROR_CODES.CLIENT_PATH_DENIED,
          error: '普通令牌无权访问该接口（资源范围见 CONTRACT §8.2）',
        });
      }

      // ★ 普通令牌 = 用户身份：不允许指定 as / actor / source / author，由服务端钉死。
      const forbid = (message) => {
        const error = new Error(message);
        error.status = 403;
        throw error;
      };

      if (isClientToken) {
        const claimedAs = url.searchParams.get('as');
        if (claimedAs !== null && claimedAs !== resolvedClientAs) {
          return sendJson(res, 403, { ok: false, error: '普通令牌不能指定 as（身份由服务端绑定）' });
        }
        url.searchParams.set('as', resolvedClientAs);
      }

      /** 读 body 并按令牌类别收口身份字段（普通令牌的身份不可由调用方决定）。 */
      const readScopedBody = async () => {
        const body = await readRawBody(req);
        if (!isClientToken) return body;
        if (body.as !== undefined && String(body.as) !== resolvedClientAs) {
          forbid('普通令牌不能指定 as（身份由服务端绑定）');
        }
        if (body.actor !== undefined && String(body.actor) !== resolvedClientAs) {
          forbid('普通令牌不能指定 actor（身份由服务端绑定）');
        }
        if (body.author !== undefined && String(body.author) !== resolvedClientAs) {
          forbid('普通令牌不能指定 author（只能写自己的记忆）');
        }
        if (body.source !== undefined && body.source !== 'ai') {
          forbid('普通令牌不能指定 source（只能是 ai）');
        }
        return {
          ...body,
          as: resolvedClientAs,
          actor: resolvedClientAs,
          author: resolvedClientAs,
        };
      };

      if (req.method === 'GET' && path === '/api/persons') {
        return sendJson(res, 200, { ok: true, persons: svc.listPersons() });
      }

      if (req.method === 'GET' && path.startsWith('/api/person/')) {
        const id = decodeURIComponent(path.slice('/api/person/'.length));
        const person = svc.getPerson(id);
        if (!person) return sendJson(res, 404, { ok: false, error: '未找到该人员' });
        return sendJson(res, 200, { ok: true, person });
      }

      if (req.method === 'POST' && path === '/api/person') {
        const input = validatePersonInput(await readScopedBody());
        const person = svc.upsertPerson(input);
        return sendJson(res, 200, { ok: true, person });
      }

      if (req.method === 'POST' && path === '/api/person/grant') {
        const input = validateGrantInput(await readScopedBody());
        const person = svc.grant(input.personId, input.accessLevel, input.note);
        return sendJson(res, 200, { ok: true, person });
      }

      if (req.method === 'POST' && path === '/api/memory') {
        // ★ 集中在边界校验：类型、长度、枚举、JSON 大小全部在这里挡掉。
        //   校验失败不产生任何写入（本层是纯函数，没碰数据库）。
        const input = validateMemoryInput(await readScopedBody());
        const memory = svc.remember(input);
        return sendJson(res, 200, { ok: true, memory });
      }

      // ── 记忆 metadata 修改 / 正文替换（P3 唯一写路径）─────────────
      // 正文不可原地改：PATCH 只接受 sensitivity/evidence/evidenceRef/extra/expiresAt/status；
      // 改正文必须走 replace（新建 + 归档旧行，同一事务）。
      const memoryPatchMatch = path.match(/^\/api\/memory\/(\d+)$/);
      if (req.method === 'PATCH' && memoryPatchMatch) {
        const body = await readScopedBody();
        const id = validateInt('id', memoryPatchMatch[1], { required: true, min: 1 });
        const patch = validateMemoryPatchInput(body);
        const memory = svc.patchMemory(id, patch, {
          as: validateIdentity('as', body.as),
          actor: validateIdentity('actor', body.actor),
        });
        return sendJson(res, 200, { ok: true, memory });
      }

      if (req.method === 'POST' && path === '/api/memory/replace') {
        const body = await readScopedBody();
        const { id, input } = validateMemoryReplaceInput(body);
        const result = svc.replaceMemory(id, input, {
          as: validateIdentity('as', body.as),
          actor: validateIdentity('actor', body.actor),
        });
        return sendJson(res, 200, {
          ok: true,
          memory: result.memory,
          replaced: result.replaced,
          outcome: result.outcome,
        });
      }

      if (req.method === 'GET' && path === '/api/recall') {
        const as = validateIdentity('as', url.searchParams.get('as'), { required: true });
        const q = validateString('q', url.searchParams.get('q') || undefined, { max: LIMITS.TITLE });
        const kindsRaw = url.searchParams.get('kinds');
        const kinds = kindsRaw ? kindsRaw.split(',').filter(Boolean) : undefined;
        const subject = validateString('subject', url.searchParams.get('subject') || undefined, {
          max: LIMITS.ORIGIN_KEY,
        });
        const limit = validateLimit(url.searchParams.get('limit'));
        // weighted=1：按权重选（不是最新 N 条），perKind 可单独指定每个 kind 的条数
        const weighted = url.searchParams.get('weighted') === '1' || url.searchParams.get('weighted') === 'true';
        const perKindRaw = url.searchParams.get('perKind');
        const perKind = perKindRaw !== null && perKindRaw !== ''
          ? validateInt('perKind', perKindRaw, { min: 1, max: LIMITS.LIMIT_MAX })
          : undefined;
        const result = svc.recall({ as, query: q, kinds, subject, limit, weighted, perKind });
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (req.method === 'GET' && path === '/api/about') {
        const subject = validateString('subject', url.searchParams.get('subject'), {
          required: true,
          max: LIMITS.ORIGIN_KEY,
        });
        const as = validateIdentity('as', url.searchParams.get('as'), { required: true });
        const limit = validateLimit(url.searchParams.get('limit'));
        const items = svc.about(subject, { as, limit });
        return sendJson(res, 200, { ok: true, items });
      }

      if (req.method === 'POST' && path === '/api/forget') {
        const body = await readScopedBody();
        const id = validateInt('id', body.id, { required: true, min: 1 });
        const as = validateIdentity('as', body.as, { required: true });
        svc.forget(id, { as });
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && path === '/api/migrate/socialv2') {
        const body = await readScopedBody();
        // ★ 只允许读取「迁移目录内的 social-v2.json」：
        //   真实路径必须位于数据库目录（或 UMEM_MIGRATE_DIR）内，
        //   目录外路径 / 路径穿越 / 指向目录外的符号链接一律拒绝。
        const resolved = resolveMigrationPath(body.path, migrateDirs);
        const result = migrateFromSocialV2(svc, resolved);
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (req.method === 'GET' && path === '/api/stats') {
        return sendJson(res, 200, { ok: true, stats: svc.stats(), affinity: svc.affinityStats() });
      }

      if (req.method === 'GET' && path === '/api/audit') {
        const limit = validateLimit(url.searchParams.get('limit')) ?? 50;
        return sendJson(res, 200, { ok: true, audit: svc.audit(limit) });
      }

      // ── 好感度 ────────────────────────────────────────────────────
      // 注意：这里【不校验身份】。谁在说话、对谁，全由桥接服务端判定后作为
      // originKey / personId 传进来（桥接持有服务 token，AI 摸不到这一层）。

      if (req.method === 'GET' && path === '/api/affinity') {
        const originKey = url.searchParams.get('originKey');
        const personId = url.searchParams.get('personId');
        if (!originKey) return sendJson(res, 400, { ok: false, error: '缺少 originKey' });
        if (!personId) return sendJson(res, 400, { ok: false, error: '缺少 personId' });
        return sendJson(res, 200, { ok: true, affinity: svc.affinityOf({ originKey, personId }) });
      }

      if (req.method === 'GET' && path === '/api/affinity/list') {
        const originKey = url.searchParams.get('originKey');
        if (!originKey) return sendJson(res, 400, { ok: false, error: '缺少 originKey' });
        return sendJson(res, 200, { ok: true, items: svc.affinityList(originKey) });
      }

      if (req.method === 'GET' && path === '/api/affinity/person') {
        const personId = url.searchParams.get('personId');
        if (!personId) return sendJson(res, 400, { ok: false, error: '缺少 personId' });
        return sendJson(res, 200, { ok: true, items: svc.affinityByPerson(personId) });
      }

      if (req.method === 'GET' && path === '/api/affinity/enabled') {
        const originKey = url.searchParams.get('originKey');
        if (!originKey) return sendJson(res, 400, { ok: false, error: '缺少 originKey' });
        return sendJson(res, 200, { ok: true, enabled: svc.affinityEnabled(originKey) });
      }

      if (req.method === 'POST' && path === '/api/affinity/adjust') {
        const body = await readScopedBody();
        if (!body.originKey) return sendJson(res, 400, { ok: false, error: '缺少 originKey' });
        if (!body.personId) return sendJson(res, 400, { ok: false, error: '缺少 personId' });

        // ★ 两处必须显式挡掉，都是冒烟测试实测抓到的真 bug：
        //
        //   1. `null` 必须等价于「没给」。JSON 客户端常把可选字段写成 null，
        //      而 Number(null) === 0 —— 会被当成「管理员手动设成 0」把好感度清零。
        //      实测 {absolute:null} 从 50 直接变 0；{delta:5,absolute:null} 也不走 delta。
        //
        //   2. 非数字绝不能落进 clamp。clampAffinity(NaN) 会返回初始值 50，
        //      于是 {absolute:'abc'} 把现值强行改写成 50，还算作一次有效变动
        //      并吃掉 AI 的 24h 额度。宁可 400，也不要静默改数据。
        const hasAbsolute = body.absolute !== undefined && body.absolute !== null;
        const hasDelta = body.delta !== undefined && body.delta !== null;
        if (!hasAbsolute && !hasDelta) {
          return sendJson(res, 400, { ok: false, error: 'delta 与 absolute 至少要给一个' });
        }

        let absolute;
        let delta;
        if (hasAbsolute) {
          absolute = Number(body.absolute);
          if (!Number.isFinite(absolute)) {
            return sendJson(res, 400, { ok: false, error: 'absolute 必须是数字' });
          }
          if (absolute < 0 || absolute > 100) {
            return sendJson(res, 400, { ok: false, error: 'absolute 必须在 0~100 之间' });
          }
        } else {
          delta = Number(body.delta);
          if (!Number.isFinite(delta)) {
            return sendJson(res, 400, { ok: false, error: 'delta 必须是数字' });
          }
        }

        const result = svc.affinityAdjust({
          originKey: validateString('originKey', body.originKey, {
            required: true,
            max: LIMITS.ORIGIN_KEY,
          }),
          personId: validateIdentity('personId', body.personId, { required: true }),
          delta,
          absolute,
          reason: validateString('reason', body.reason, { max: LIMITS.NOTE }),
          actor: validateIdentity('actor', body.actor),
          source: body.source,
        });
        return sendJson(res, 200, { ok: true, affinity: result });
      }

      if (req.method === 'GET' && path === '/api/affinity/history') {
        const originKey = validateString('originKey', url.searchParams.get('originKey') || undefined, {
          max: LIMITS.ORIGIN_KEY,
        });
        const personId = validateIdentity('personId', url.searchParams.get('personId') || undefined);
        const limit = validateLimit(url.searchParams.get('limit')) ?? 50;
        return sendJson(res, 200, {
          ok: true,
          items: svc.affinityHistory({ originKey, personId, limit }),
        });
      }

      if (req.method === 'GET' && path === '/api/affinity/switches') {
        return sendJson(res, 200, { ok: true, switches: svc.affinitySwitches() });
      }

      if (req.method === 'POST' && path === '/api/affinity/switch') {
        const body = await readScopedBody();
        const result = svc.affinitySetSwitch({
          scope: validateString('scope', body.scope, { required: true, max: LIMITS.ORIGIN_KEY }),
          enabled: validateBool('enabled', body.enabled, { required: true }),
          note: validateString('note', body.note, { max: LIMITS.NOTE }),
          actor: validateIdentity('actor', body.actor),
        });
        return sendJson(res, 200, { ok: true, switch: result });
      }

      // ── 世界书（World Book）────────────────────────────────────────
      // 设计稿 §6.1。鉴权沿用上面的 token 机制（走到这里说明已经过了鉴权）。

      // 书的 CRUD（admin-only，见 http/authz.js）
      if (req.method === 'GET' && path === '/api/worldbook/books') {
        return sendJson(res, 200, {
          ok: true,
          items: svc.worldBookBookList({
            includeDisabled: url.searchParams.get('includeDisabled') !== '0',
            limit: validateLimit(url.searchParams.get('limit')),
          }),
        });
      }

      if (req.method === 'GET' && path === '/api/worldbook/book') {
        const id = validateString('id', url.searchParams.get('id'), {
          required: true,
          max: 64,
          trim: true,
        });
        return sendJson(res, 200, { ok: true, book: svc.worldBookBookGet(id) });
      }

      if (req.method === 'POST' && path === '/api/worldbook/book') {
        const input = validateWorldBookBookInput(await readScopedBody());
        return sendJson(res, 200, { ok: true, book: svc.worldBookBookUpsert(input) });
      }

      if (req.method === 'POST' && path === '/api/worldbook/book/delete') {
        const body = await readScopedBody();
        const id = validateString('id', body.id, { required: true, max: 64, trim: true });
        return sendJson(res, 200, { ok: true, ...svc.worldBookBookDelete(id) });
      }

      if (req.method === 'GET' && path === '/api/worldbook/list') {
        const items = svc.worldBookList({
          bookId: validateString('bookId', url.searchParams.get('bookId') || undefined, { max: 64 }),
          q: validateString('q', url.searchParams.get('q') || undefined, { max: LIMITS.TITLE }),
          limit: validateLimit(url.searchParams.get('limit')),
          includeDisabled: url.searchParams.get('includeDisabled') !== '0',
        });
        return sendJson(res, 200, { ok: true, items, stats: svc.worldBookStats() });
      }

      if (req.method === 'GET' && path === '/api/worldbook/injections') {
        const originKey = validateString('originKey', url.searchParams.get('originKey') || undefined, {
          max: LIMITS.ORIGIN_KEY,
        });
        const limit = validateLimit(url.searchParams.get('limit'));
        return sendJson(res, 200, { ok: true, items: svc.worldBookInjections(originKey, limit) });
      }

      if (req.method === 'POST' && path === '/api/worldbook/entry') {
        const input = validateWorldBookInput(await readScopedBody());
        const entry = svc.worldBookUpsert(input);
        return sendJson(res, 200, { ok: true, entry });
      }

      if (req.method === 'POST' && path === '/api/worldbook/entry/delete') {
        const body = await readScopedBody();
        const id = validateString('id', body.id, { required: true, max: 64, trim: true });
        // 软删（enabled=0）。真删只走 CLI/测试，HTTP 不暴露。
        const result = svc.worldBookDelete(id);
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (req.method === 'POST' && path === '/api/worldbook/resolve') {
        const body = await readScopedBody();
        // ★ 这里故意【默认只算不写】：调试接口被反复调用不该污染注入记账。
        //   需要记账时显式传 record:true（桥接的唤醒路径用它）。
        const result = svc.worldBookResolve({
          scanText: validateString('scanText', body.scanText ?? '', {
            max: LIMITS.SCAN_TEXT,
          }),
          originKey: validateString('originKey', body.originKey ?? '', {
            max: LIMITS.ORIGIN_KEY,
          }),
          options: validateObject('options', body.options, {
            maxBytes: LIMITS.OPTIONS_BYTES,
          }) ?? {},
          record: validateBool('record', body.record) ?? false,
          turn: validateInt('turn', body.turn, { min: 0, max: LIMITS.TURN_MAX }) ?? 0,
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (req.method === 'POST' && path === '/api/worldbook/inject') {
        const body = await readScopedBody();
        const result = svc.worldBookInject({
          originKey: validateString('originKey', body.originKey, {
            required: true,
            max: LIMITS.ORIGIN_KEY,
          }),
          entryIds: validateStringArray('entryIds', body.entryIds ?? [], {
            maxItems: LIMITS.ENTRY_IDS,
            maxLen: 64,
          }),
          turn: validateInt('turn', body.turn, { min: 0, max: LIMITS.TURN_MAX }),
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      return sendJson(res, 404, { ok: false, error: '未找到接口' });
    } catch (err) {
      const { status, code, message } = mapError(err);
      return sendJson(res, status, { ok: false, code, error: message });
    }
  }

  const server = createServer(handler);
  // Team-facing deployments should put this localhost service behind a
  // reverse proxy/VPN. These limits also protect local callers from slowloris
  // and sockets that remain open after a request has stalled.
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;

  // ★ 过期记忆清理：启动一次 + 之后每小时一次。
  //   以前 purgeExpired() 只有单测在调，线上根本没人跑 —— 于是 expires_at 形同虚设，
  //   实测 main 库里躺着 181 小时前的待办和 8 条每日状态更新，全都在每轮唤醒里被注入。
  const sweep = () => {
    try {
      const n = svc.purgeExpired();
      if (n > 0) console.log(`[umem] 清理过期记忆 ${n} 条`);
    } catch (error) {
      console.error('[umem] 清理过期记忆失败:', error?.message ?? error);
    }
  };
  sweep();
  const purgeTimer = setInterval(sweep, 60 * 60 * 1000);
  purgeTimer.unref?.();
  let closed = false;
  // ★ listen() 是异步的。若调用方【解构】port（const { port } = startServer(...)），
  //   会在 listen 完成前就读 getter，拿到 null 后回退成传入值（传 0 时就是 0）——
  //   冒烟测试踩到 EADDRNOTAVAIL。用 ready 明确等待真实端口。
  const ready = new Promise((resolveReady, rejectReady) => {
    server.once('listening', () => resolveReady(server.address()?.port ?? port));
    server.once('error', rejectReady);
  });
  server.listen(port, '127.0.0.1');

  return {
    server,
    ready,
    get port() {
      return server.address()?.port || port;
    },
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      clearInterval(purgeTimer);
      return new Promise((resolveClose, reject) => {
        if (!server.listening) {
          svc.close();
          resolveClose();
          return;
        }
        server.close((err) => {
          svc.close();
          if (err) reject(err);
          else resolveClose();
        });
      });
    },
  };
}
