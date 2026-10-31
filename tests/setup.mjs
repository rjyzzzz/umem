// tests/setup.mjs —— 离线回归的运行时 no-egress 拦截（计划书 §27.4）。
//
// 由 scripts/run-tests.mjs 以 `--import` 预加载；也可以被 meta 测试直接 import。
// 规则：只允许 loopback（127.0.0.1 / ::1 / localhost，任意端口）；
// 需要额外 host 时必须显式 `UMEM_TEST_ALLOW_HOSTS=host1,host2`，且测试报告打印 allowlist。
import http from 'node:http';
import https from 'node:https';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const extra = String(process.env.UMEM_TEST_ALLOW_HOSTS ?? '')
  .split(',')
  .map((host) => host.trim().toLowerCase())
  .filter(Boolean);
export const ALLOWED_HOSTS = Object.freeze([...new Set([...LOOPBACK, ...extra])]);

export class EgressBlockedError extends Error {
  constructor(host) {
    super(`EgressBlockedError: 测试进程禁止访问非 loopback host: ${host}`);
    this.name = 'EgressBlockedError';
    this.code = 'EGRESS_BLOCKED';
    this.host = host;
  }
}

export function isHostAllowed(host) {
  return ALLOWED_HOSTS.includes(String(host ?? '').toLowerCase());
}

function assertHostAllowed(host) {
  const normalized = String(host ?? '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!isHostAllowed(normalized)) throw new EgressBlockedError(normalized);
}

function install() {
  if (globalThis.__UMEM_NO_EGRESS_INSTALLED__) return;
  globalThis.__UMEM_NO_EGRESS_INSTALLED__ = true;

  const originalFetch = globalThis.fetch;
  if (typeof originalFetch === 'function') {
    globalThis.fetch = async function guardedFetch(input, init) {
      const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
      assertHostAllowed(url.hostname);
      return originalFetch.call(this, input, init);
    };
  }

  const originals = new Map([
    [http, http.request],
    [https, https.request],
  ]);
  for (const [mod, original] of originals) {
    const wrapped = function guardedRequest(...args) {
      // 支持 request(url[, options][, cb]) 与 request(options[, cb])
      let host = null;
      const first = args[0];
      if (first instanceof URL) host = first.hostname;
      else if (typeof first === 'string') host = new URL(first).hostname;
      else if (first && typeof first === 'object') host = first.hostname ?? first.host ?? null;
      if (host) assertHostAllowed(String(host).replace(/:\d+$/, ''));
      return original.apply(this, args);
    };
    mod.request = wrapped;
  }

  console.error(`[no-egress] allowlist: ${ALLOWED_HOSTS.join(', ')}`);
}

install();
