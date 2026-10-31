// umem/http/authz —— HTTP 身份/路径策略的唯一实现。
//
// 关键裁决（计划书 §21.3 / §24.6）：
// - `UMEM_ADMIN_TOKEN` 缺失时，admin-only 接口一律 fail-closed：
//   403 `ADMIN_TOKEN_NOT_CONFIGURED`，绝不允许主令牌「自动升级」为 admin。
// - 主令牌仍然保留 service 身份：普通读写（recall / memory / affinity /
//   worldbook 读）不受影响，只是不能执行管理能力。
// - 本文件不直接读取环境变量；配置由入口层解析后以参数传入（arch-guard: no-direct-env）。
import { ERROR_CODES } from '../../shared/errors/index.js';

/** 严格 admin-only 的路径（方法无关；路由本身只接受文档列出的方法）。 */
export const ADMIN_ONLY_PATHS = Object.freeze([
  '/api/person',
  '/api/person/grant',
  '/api/migrate/socialv2',
  '/api/audit',
  // 世界书是运维内容：写默认 admin-only；读/解析/记账仍允许 service。
  '/api/worldbook/entry',
  '/api/worldbook/entry/delete',
  // 世界书的「书」是运维内容，CRUD 默认 admin-only。
  '/api/worldbook/book',
  '/api/worldbook/books',
  '/api/worldbook/book/delete',
]);

/** 过渡期可用 UMEM_WORLDBOOK_WRITE=main 放行的写路径（读路径不在此列）。 */
export const WORLDBOOK_WRITE_PATHS = Object.freeze([
  '/api/worldbook/entry',
  '/api/worldbook/entry/delete',
]);

export function isWorldbookWritePath(pathname) {
  return WORLDBOOK_WRITE_PATHS.includes(pathname);
}

export const ADMIN_ONLY_PREFIXES = Object.freeze(['/api/admin/']);

export function isAdminOnlyPath(pathname) {
  if (ADMIN_ONLY_PATHS.includes(pathname)) return true;
  return ADMIN_ONLY_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/**
 * 判断一个 admin-only 请求是否放行。
 *
 * @param {object} p
 * @param {string} p.pathname
 * @param {boolean} p.isAdminToken 请求 token 是否等于已配置的 admin token
 * @param {boolean} p.isClientToken 请求 token 是否等于普通用户 token
 * @param {boolean} p.isMainToken 请求 token 是否等于主（service）token
 * @param {boolean} p.adminConfigured 是否配置了 admin token
 * @param {boolean} p.worldbookWriteMain 显式 UMEM_WORLDBOOK_WRITE=main
 * @returns {{allowed:true, via?:string}|{allowed:false,status:number,code:string,message:string}}
 */
export function authorizeAdminRequest({
  pathname,
  isAdminToken,
  isClientToken,
  isMainToken = false,
  adminConfigured,
  worldbookWriteMain = false,
}) {
  if (!isAdminOnlyPath(pathname)) return { allowed: true };

  // 过渡期唯一例外：显式 UMEM_WORLDBOOK_WRITE=main 时，service 令牌可写世界书。
  // 其它 admin-only 接口不因此放开；也不影响 admin 缺失时其它接口 fail-closed。
  if (isWorldbookWritePath(pathname) && worldbookWriteMain && isMainToken && !isClientToken) {
    return { allowed: true, via: 'compat-main' };
  }

  if (!adminConfigured) {
    return {
      allowed: false,
      status: 403,
      code: ERROR_CODES.ADMIN_TOKEN_NOT_CONFIGURED,
      message: '未配置管理令牌（UMEM_ADMIN_TOKEN）：管理接口已禁用（fail-closed）',
    };
  }
  if (isClientToken) {
    return {
      allowed: false,
      status: 403,
      code: ERROR_CODES.CLIENT_PATH_DENIED,
      message: '管理接口不允许普通调用方访问',
    };
  }
  if (!isAdminToken) {
    return {
      allowed: false,
      status: 403,
      code: ERROR_CODES.ADMIN_TOKEN_REQUIRED,
      message: '该接口需要管理令牌（UMEM_ADMIN_TOKEN）',
    };
  }
  return { allowed: true };
}

/** 普通令牌的资源白名单（原 server.js 里的 clientAllowed，搬到 HTTP 层）。 */
export function clientAllowed(method, pathname, url, clientAs) {
  if (method === 'GET') {
    if (pathname === '/api/recall' || pathname === '/api/about') return true;
    if (pathname === '/api/affinity/enabled') return true;
    if (pathname === '/api/affinity' || pathname === '/api/affinity/person' || pathname === '/api/affinity/history') {
      return url.searchParams.get('personId') === clientAs;
    }
    if (pathname.startsWith('/api/person/')) {
      let id;
      try {
        id = decodeURIComponent(pathname.slice('/api/person/'.length));
      } catch {
        return false;
      }
      return id === clientAs;
    }
    return false;
  }
  if (method === 'POST') {
    return pathname === '/api/memory' || pathname === '/api/forget';
  }
  return false;
}
