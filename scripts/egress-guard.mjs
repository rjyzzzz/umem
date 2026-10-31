#!/usr/bin/env node
// 静态 no-egress 扫描（计划书 §27.4 第 2 层）。
//
// 不能只 grep "fetch("：要按文件允许清单判断，并只拦真正的网络调用。
// 远程地址只允许出现在显式 allowlist 文件；tests/** 中的远程 URL 一律失败。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 与 tests/setup.mjs 的运行时 allowlist 保持同一份列表。 */
export const NETWORK_ALLOWLIST = Object.freeze([
  'tests/setup.mjs',
  'src/extract/llm.js',
  'src/collect/onebot.js',
  // 手动 OneBot 能力探测脚本（默认指向本地 loopback）；不属于生产路径。
  'src/collect/_probe_onebot.mjs',
  'src/bridge/',
]);

function allFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) allFiles(full, out);
    else if (/\.(?:js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

function rel(file) {
  return path.relative(ROOT, file).replaceAll(path.sep, '/');
}

function isAllowed(file) {
  return NETWORK_ALLOWLIST.some((entry) => file === entry || file.startsWith(entry));
}

const REMOTE_URL = /https?:\/\/(?!(?:127\.0\.0\.1|localhost|\[::1\])(?:[:/]|$))/i;

/**
 * @returns {{files:string[], errors:string[], allowlist:string[]}}
 */
export function runEgressGuard({ root = ROOT } = {}) {
  const errors = [];
  const files = [
    ...allFiles(path.join(root, 'src')),
    ...allFiles(path.join(root, 'tests')),
  ];
  for (const file of files) {
    const fileRel = rel(file);
    // 测试文件里的 fetch 允许（必须指向本地桩服务）；但远程 URL 字面量一律失败。
    const isTest = fileRel.startsWith('tests/') || fileRel.endsWith('.test.js');
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      const lineNo = index + 1;
      const allowLine = /egress-allow:\s*([^\s—-]+)/.exec(line);
      if (isTest) {
        if (REMOTE_URL.test(line) && !allowLine) {
          errors.push(`remote-url ${fileRel}:${lineNo}: ${line.trim()}`);
        }
        return;
      }
      if (isAllowed(fileRel) || allowLine) return;
      if (/\bfetch\s*\(|https?\.request\s*\(|https?\.get\s*\(/.test(line)) {
        errors.push(`network-call ${fileRel}:${lineNo}: ${line.trim()}`);
      }
    });
  }
  return { files, errors, allowlist: [...NETWORK_ALLOWLIST] };
}

function isDirectRun() {
  return process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

if (isDirectRun()) {
  const result = runEgressGuard();
  if (result.errors.length) {
    for (const error of result.errors) console.error(`FAIL ${error}`);
    process.exitCode = 1;
  } else {
    console.log(`PASS egress guard (${result.files.length} files, allowlist: ${result.allowlist.join(', ')})`);
  }
}
