// llm-boundary.test.js
// 部署硬化专项：外部 LLM 的发送开关与输入上限（不实际联网）。
// 直接 `node src/extract/llm-boundary.test.js` 运行。
import assert from 'node:assert';
import { createOpenCodeLlm } from './llm.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('UMEM_LLM_ENABLED=0：直接拒绝，不读 key、不发请求', async () => {
  const llm = createOpenCodeLlm({ enabled: false, keyPath: 'Z:/definitely-not-exist.key' });
  await assert.rejects(() => llm('任意内容', { system: 's' }), /已禁用/);
});

test('环境变量 UMEM_LLM_ENABLED=0 同样生效（默认值来自 env）', async () => {
  const saved = process.env.UMEM_LLM_ENABLED;
  process.env.UMEM_LLM_ENABLED = '0';
  try {
    const llm = createOpenCodeLlm({ keyPath: 'Z:/definitely-not-exist.key' });
    await assert.rejects(() => llm('任意内容', { system: 's' }), /已禁用/);
  } finally {
    if (saved === undefined) delete process.env.UMEM_LLM_ENABLED;
    else process.env.UMEM_LLM_ENABLED = saved;
  }
});

test('超过输入上限：拒绝发送，不截断（截断会破坏 evidence 溯源）', async () => {
  const llm = createOpenCodeLlm({
    maxInputChars: 10,
    keyPath: 'Z:/definitely-not-exist.key',
  });
  await assert.rejects(() => llm('x'.repeat(50), { system: 's' }), /上限/);
});

test('未超限但 key 不存在：报错来自读 key，说明已过数据边界检查', async () => {
  const llm = createOpenCodeLlm({
    maxInputChars: 1000,
    keyPath: 'Z:/definitely-not-exist.key',
  });
  await assert.rejects(() => llm('short', { system: 's' }), /ENOENT|no such file|key/i);
});

// ── runner ──────────────────────────────────────────────────────
let passed = 0;
const failures = [];
for (const t of tests) {
  try {
    await t.fn();
    passed++;
  } catch (err) {
    failures.push({ name: t.name, err });
    console.error(`FAIL: ${t.name}\n${err.stack}`);
  }
}

if (failures.length > 0) {
  console.error(`\n${failures.length} test(s) failed`);
  process.exit(1);
}
console.log(`OK ${passed} tests`);
