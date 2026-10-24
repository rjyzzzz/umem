// onebot-timeout.test.js
// 第三批专项回归：OneBot 调用的超时、响应体上限、错误分类与 token 不泄露。
// 直接 `node src/collect/onebot-timeout.test.js` 运行。
import http from 'node:http';
import assert from 'node:assert';
import { createOneBotClient } from './onebot.js';

const TOKEN = 'SECRET-TOKEN-DO-NOT-LEAK';
const LIMIT = 1024;

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function makeClient(base) {
  return createOneBotClient({
    httpUrl: base,
    wsUrl: 'ws://127.0.0.1:1',
    accessToken: TOKEN,
    requestTimeoutMs: 400,
    maxResponseBytes: LIMIT,
  });
}

async function withServer(handler, fn) {
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    req.on('error', () => {});
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('正常响应：解析 JSON 并返回', async () => {
  await withServer(
    (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data: [1, 2, 3] }));
    },
    async (base) => {
      const out = await makeClient(base).call('get_group_list');
      assert.deepEqual(out.data, [1, 2, 3]);
    }
  );
});

test('上游不返回：在超时内失败，错误信息含 action', async () => {
  await withServer(
    () => {
      /* 故意不响应：模拟「TCP 通但不返回」的半死上游 */
    },
    async (base) => {
      const t0 = Date.now();
      await assert.rejects(
        () => makeClient(base).call('get_group_list'),
        (err) => {
          assert.match(err.message, /get_group_list/);
          assert.match(err.message, /超时/);
          assert.equal(err.message.includes(TOKEN), false, '错误信息绝不能带 token');
          return true;
        }
      );
      const cost = Date.now() - t0;
      assert.ok(cost < 5000, `应在超时附近失败，实际 ${cost}ms`);
    }
  );
});

test('Content-Length 超限：直接拒绝，不读 body', async () => {
  await withServer(
    (req, res) => {
      res.writeHead(200, { 'content-length': String(50 * 1024 * 1024) });
      res.write('x');
      // 客户端会立刻断开，这里不需要再写
    },
    async (base) => {
      await assert.rejects(
        () => makeClient(base).call('get_friend_list'),
        /响应体过大|超时|中断/
      );
    }
  );
});

test('无 Content-Length 但实际超限：累计字节数触发上限', async () => {
  await withServer(
    (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      // chunked：不给 Content-Length，持续写超限数据
      res.write(Buffer.alloc(LIMIT * 2, 0x61));
    },
    async (base) => {
      await assert.rejects(
        () => makeClient(base).call('get_group_list'),
        (err) => {
          assert.match(err.message, /响应体过大/);
          assert.equal(err.message.includes(TOKEN), false);
          return true;
        }
      );
    }
  );
});

test('非 2xx：报状态码，且不带 token', async () => {
  await withServer(
    (req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"status":"failed"}');
    },
    async (base) => {
      await assert.rejects(
        () => makeClient(base).call('send_msg'),
        (err) => {
          assert.match(err.message, /send_msg/);
          assert.match(err.message, /503/);
          assert.equal(err.message.includes(TOKEN), false);
          return true;
        }
      );
    }
  );
});

test('非法 JSON：明确报 invalid JSON', async () => {
  await withServer(
    (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('not-json');
    },
    async (base) => {
      await assert.rejects(
        () => makeClient(base).call('get_login_info'),
        /invalid JSON/
      );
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
