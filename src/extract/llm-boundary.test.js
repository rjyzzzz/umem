// llm-boundary.test.js
// 外部 LLM 边界：发送开关、输入/输出上限、重试分类、错误信息不泄露。
// 直接 `node src/extract/llm-boundary.test.js` 运行（不实际联网）。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createOpenCodeLlm } from './llm.js';

const KEY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-llm-'));
const KEY_PATH = path.join(KEY_DIR, 'key');
fs.writeFileSync(KEY_PATH, 'test-key');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

async function withServer(handler, fn) {
  const state = { hits: 0 };
  const server = http.createServer((req, res) => {
    state.hits += 1;
    req.on('error', () => {});
    res.on('error', () => {});
    handler(req, res, state);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/v1/chat`;
  try {
    await fn(base, state);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

function makeLlm(endpoint, opts = {}) {
  return createOpenCodeLlm({
    endpoint,
    keyPath: KEY_PATH,
    retryDelayMs: 1,
    maxRetries: 2,
    timeoutMs: 1500,
    ...opts,
  });
}

const okBody = (content) => JSON.stringify({ choices: [{ message: { content } }] });

// ── 发送开关 / 输入上限（不联网）────────────────────────────────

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

// ── 重试分类与响应上限（本地桩服务）────────────────────────────

test('成功响应：直接返回 content，只请求一次', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(okBody('hello'));
    },
    async (base, state) => {
      const out = await makeLlm(base)('prompt', { system: 's' });
      assert.equal(out, 'hello');
      assert.equal(state.hits, 1);
    }
  );
});

test('4xx（400）：不重试，直接失败', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"error":"bad request"}');
    },
    async (base, state) => {
      await assert.rejects(() => makeLlm(base)('prompt', { system: 's' }), /HTTP 400/);
      assert.equal(state.hits, 1, '4xx 不应重试');
    }
  );
});

test('401 认证失败：不重试，且错误信息不含 key', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"unauthorized"}');
    },
    async (base, state) => {
      await assert.rejects(
        () => makeLlm(base)('prompt', { system: 's' }),
        (err) => {
          assert.match(err.message, /HTTP 401/);
          assert.equal(err.message.includes('test-key'), false, '错误信息不能带 key');
          return true;
        }
      );
      assert.equal(state.hits, 1);
    }
  );
});

test('500：按 maxRetries 重试后失败（共 3 次）', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      res.writeHead(500);
      res.end('boom');
    },
    async (base, state) => {
      await assert.rejects(() => makeLlm(base)('prompt', { system: 's' }), /HTTP 500/);
      assert.equal(state.hits, 3);
    }
  );
});

test('429：限流会重试（共 3 次）', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      res.writeHead(429);
      res.end('rate limited');
    },
    async (base, state) => {
      await assert.rejects(() => makeLlm(base)('prompt', { system: 's' }), /HTTP 429/);
      assert.equal(state.hits, 3);
    }
  );
});

test('非法 JSON：不重试', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('not-json');
    },
    async (base, state) => {
      await assert.rejects(() => makeLlm(base)('prompt', { system: 's' }), /not valid JSON/);
      assert.equal(state.hits, 1, '非法 JSON 不应重试');
    }
  );
});

test('响应体超限：拒绝解析，且不重试', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      // 无 Content-Length，chunked 持续写超限数据
      res.write(Buffer.alloc(4096, 0x61));
    },
    async (base, state) => {
      await assert.rejects(
        () => makeLlm(base, { maxResponseBytes: 1024 })('prompt', { system: 's' }),
        /响应体过大/
      );
      assert.equal(state.hits, 1);
    }
  );
});

test('超时：重试到上限后失败，错误可读且不含 key', async () => {
  await withServer(
    () => {
      /* 故意不响应 */
    },
    async (base, state) => {
      await assert.rejects(
        () => makeLlm(base, { timeoutMs: 50 })('prompt', { system: 's' }),
        (err) => {
          assert.match(err.message, /timed out/);
          assert.equal(err.message.includes('test-key'), false);
          return true;
        }
      );
      assert.equal(state.hits, 3);
    }
  );
});

test('错误响应正文包含用户文本时，错误信息不得回显', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      res.writeHead(400, { 'content-type': 'text/plain' });
      // 模拟供应商把用户 prompt / 聊天内容回显在错误体里
      res.end('invalid request: 用户的私密聊天内容 SECRET-USER-TEXT');
    },
    async (base) => {
      await assert.rejects(
        () => makeLlm(base)('prompt', { system: 's' }),
        (err) => {
          assert.match(err.message, /HTTP 400/);
          assert.equal(err.message.includes('SECRET-USER-TEXT'), false, '不得回显用户内容');
          assert.equal(err.message.includes('私密'), false, '不得回显用户内容');
          return true;
        }
      );
    }
  );
});

test('5xx 重试耗尽后：错误只含状态/重试次数，不含正文', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('upstream echoed: SECRET-USER-TEXT');
    },
    async (base, state) => {
      await assert.rejects(
        () => makeLlm(base)('prompt', { system: 's' }),
        (err) => {
          assert.match(err.message, /HTTP 503/);
          assert.match(err.message, /已重试 2 次/);
          assert.equal(err.message.includes('SECRET-USER-TEXT'), false);
          return true;
        }
      );
      assert.equal(state.hits, 3);
    }
  );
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
