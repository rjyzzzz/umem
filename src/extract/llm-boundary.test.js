// llm-boundary.test.js
// 外部 LLM 边界：发送开关、输入/输出上限、重试分类、错误信息不泄露。
// 直接 `node src/extract/llm-boundary.test.js` 运行（不实际联网）。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createOpenCodeLlm, parseEnabled } from './llm.js';
import { createSqliteEgressAudit, LLM_EGRESS_COLUMNS } from '../shared/egress/sqliteAudit.js';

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

function policyFor(host = '127.0.0.1', extra = {}) {
  return {
    provider: 'local-test',
    endpointHost: host,
    retentionDays: 0,
    trainingUse: false,
    approvedBy: 'test-suite',
    policyId: 'policy-test-1',
    ...extra,
  };
}

/** 测试用“显式开发 sink”：没有持久性，因此必须配合 allowUnverifiedAudit。 */
const DEV_AUDIT = () => {};

function makeLlm(endpoint, opts = {}) {
  return createOpenCodeLlm({
    endpoint,
    keyPath: KEY_PATH,
    retryDelayMs: 1,
    maxRetries: 2,
    timeoutMs: 1500,
    enabled: true,
    retentionPolicy: policyFor(),
    // 默认给一个显式的开发测试 sink，让不关心审计的边界用例仍可运行；
    // 需要持久审计的用例通过 opts.auditEgress 覆盖。
    auditEgress: DEV_AUDIT,
    allowUnverifiedAudit: true,
    ...opts,
  });
}

const okBody = (content) => JSON.stringify({ choices: [{ message: { content } }] });

/** 为每个用例创建独立的临时 SQLite 审计库，结束后关闭并删除。 */
async function withSqliteAudit(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-egress-db-'));
  const dbPath = path.join(dir, 'egress.db');
  const audit = createSqliteEgressAudit(dbPath);
  try {
    return await fn(audit, dbPath);
  } finally {
    audit.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 临时设置/删除 env，用例结束后恢复（避免测试间串味）。 */
async function withEnv(vars, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(vars)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// ── 发送开关 / 输入上限（不联网）────────────────────────────────

test('默认关闭：没有 UMEM_LLM_ENABLED=1 时直接拒绝，不读 key、不发请求', async () => {
  const llm = createOpenCodeLlm({ enabled: false, keyPath: 'Z:/definitely-not-exist.key' });
  await assert.rejects(() => llm('任意内容', { system: 's' }), /已禁用/);
  assert.equal(parseEnabled(undefined), false);
  assert.equal(parseEnabled('0'), false);
  assert.equal(parseEnabled('false'), false);
  assert.equal(parseEnabled('1'), true);
  assert.equal(parseEnabled('true'), true);
  assert.equal(parseEnabled('on'), true);
});

test('环境变量未设置时默认 off（不再默认开启）', async () => {
  const saved = process.env.UMEM_LLM_ENABLED;
  delete process.env.UMEM_LLM_ENABLED;
  try {
    const llm = createOpenCodeLlm({ keyPath: 'Z:/definitely-not-exist.key' });
    await assert.rejects(() => llm('任意内容', { system: 's' }), /已禁用/);
  } finally {
    if (saved === undefined) delete process.env.UMEM_LLM_ENABLED;
    else process.env.UMEM_LLM_ENABLED = saved;
  }
});

test('开启但缺 retentionPolicy：创建即失败（LLM_RETENTION_POLICY_MISSING）', () => {
  assert.throws(
    () => createOpenCodeLlm({ enabled: true, endpoint: 'http://127.0.0.1:1/v1', keyPath: KEY_PATH }),
    (err) => {
      assert.equal(err.code, 'LLM_RETENTION_POLICY_MISSING');
      return true;
    }
  );
});

test('policy host 与 endpoint 不匹配：创建即失败（LLM_ENDPOINT_NOT_APPROVED）', () => {
  assert.throws(
    () => createOpenCodeLlm({
      enabled: true,
      endpoint: 'http://127.0.0.1:1/v1',
      keyPath: KEY_PATH,
      retentionPolicy: policyFor('api.example.com'),
    }),
    (err) => {
      assert.equal(err.code, 'LLM_ENDPOINT_NOT_APPROVED');
      return true;
    }
  );
});

test('超过输入上限：拒绝发送，不截断（截断会破坏 evidence 溯源）', async () => {
  const llm = createOpenCodeLlm({
    enabled: true,
    endpoint: 'http://127.0.0.1:1/v1',
    retentionPolicy: policyFor(),
    maxInputChars: 10,
    keyPath: 'Z:/definitely-not-exist.key',
    auditEgress: DEV_AUDIT,
    allowUnverifiedAudit: true,
  });
  await assert.rejects(() => llm('x'.repeat(50), { system: 's' }), /上限/);
});

test('未超限但 key 不存在：报错来自读 key，说明已过数据边界检查', async () => {
  const llm = createOpenCodeLlm({
    enabled: true,
    endpoint: 'http://127.0.0.1:1/v1',
    retentionPolicy: policyFor(),
    maxInputChars: 1000,
    keyPath: 'Z:/definitely-not-exist.key',
    auditEgress: DEV_AUDIT,
    allowUnverifiedAudit: true,
  });
  await assert.rejects(() => llm('short', { system: 's' }), /ENOENT|no such file|key/i);
});

// ── P8 默认安全边界：开启 = 必须有可验证持久审计 ─────────────────

test('启用但无持久审计：创建即失败 LLM_EGRESS_SINK_REQUIRED，0 次网络请求', async () => {
  // 显式清空外部 sink 相关 env，避免宿主环境预置的审计配置让本用例“意外有 sink”。
  await withEnv({
    UMEM_LLM_EGRESS_DB: undefined,
    UMEM_LLM_EGRESS_LOG: undefined,
    UMEM_LLM_EGRESS_ALLOW_JSONL: undefined,
  }, async () => {
    await withServer(
      (req, res) => {
        req.resume();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(okBody('must-not-happen'));
      },
      async (base, state) => {
        for (const auditEgress of [undefined, null]) {
          assert.throws(
            () => createOpenCodeLlm({
              enabled: true,
              endpoint: base,
              keyPath: KEY_PATH,
              retentionPolicy: policyFor(),
              auditEgress,
              allowUnverifiedAudit: false,
            }),
            (err) => {
              assert.equal(err.code, 'LLM_EGRESS_SINK_REQUIRED', String(auditEgress));
              return true;
            }
          );
        }
        assert.equal(state.hits, 0, '没有持久审计时绝不能发出任何网络请求');
      }
    );
  });
});

test('JSONL 不是默认可验证 sink：未显式开发开关时拒绝创建，0 次网络请求', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-egress-jsonl-deny-'));
  const logPath = path.join(dir, 'egress.jsonl');
  try {
    await withEnv({
      UMEM_LLM_EGRESS_DB: undefined,
      UMEM_LLM_EGRESS_LOG: logPath,
      UMEM_LLM_EGRESS_ALLOW_JSONL: undefined,
    }, async () => {
      await withServer(
        (req, res) => {
          req.resume();
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(okBody('must-not-happen'));
        },
        async (base, state) => {
          assert.throws(
            () => createOpenCodeLlm({
              enabled: true,
              endpoint: base,
              keyPath: KEY_PATH,
              retentionPolicy: policyFor(),
            }),
            (err) => {
              assert.equal(err.code, 'LLM_EGRESS_SINK_REQUIRED');
              assert.match(err.message, /UMEM_LLM_EGRESS_ALLOW_JSONL/);
              return true;
            }
          );
          assert.equal(state.hits, 0);
        }
      );
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('JSONL 显式开发测试 sink：UMEM_LLM_EGRESS_ALLOW_JSONL=1 时才可发送并落一行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-egress-jsonl-allow-'));
  const logPath = path.join(dir, 'egress.jsonl');
  try {
    await withEnv({
      UMEM_LLM_EGRESS_DB: undefined,
      UMEM_LLM_EGRESS_LOG: logPath,
      UMEM_LLM_EGRESS_ALLOW_JSONL: '1',
    }, async () => {
      await withServer(
        (req, res) => {
          req.resume();
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(okBody('ok'));
        },
        async (base, state) => {
          const llm = createOpenCodeLlm({
            enabled: true,
            endpoint: base,
            keyPath: KEY_PATH,
            retentionPolicy: policyFor(),
          });
          assert.equal(await llm('SECRET-JSONL-TEXT', { system: 's' }), 'ok');
          assert.equal(state.hits, 1);
          const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
          assert.equal(lines.length, 1);
          const record = JSON.parse(lines[0]);
          assert.equal(record.action, 'llm_egress');
          assert.equal(record.attempt, 0);
          assert.equal(JSON.stringify(record).includes('SECRET-JSONL-TEXT'), false);
        }
      );
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UMEM_LLM_EGRESS_DB：env 默认解析为持久 sink，成功写一行 success', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-egress-envdb-'));
  const dbPath = path.join(dir, 'egress.db');
  try {
    await withEnv({
      UMEM_LLM_EGRESS_DB: dbPath,
      UMEM_LLM_EGRESS_LOG: undefined,
      UMEM_LLM_EGRESS_ALLOW_JSONL: undefined,
    }, async () => {
      await withServer(
        (req, res) => {
          req.resume();
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(okBody('hello'));
        },
        async (base, state) => {
          const llm = createOpenCodeLlm({
            enabled: true,
            endpoint: base,
            keyPath: KEY_PATH,
            retentionPolicy: policyFor(),
          });
          try {
            assert.equal(await llm('SECRET-ENVDB-TEXT', { system: 's' }), 'hello');
            assert.equal(state.hits, 1);
          } finally {
            // 关闭 env sink 的 SQLite 连接，否则 Windows 上临时目录无法删除。
            llm.close();
          }
        }
      );

      const audit = createSqliteEgressAudit(dbPath);
      try {
        const rows = audit.list();
        assert.equal(rows.length, 1);
        assert.equal(rows[0].outcome, 'success');
        assert.equal(rows[0].endpointHost, '127.0.0.1');
        const bytes = fs.readFileSync(dbPath);
        assert.equal(bytes.includes(Buffer.from('SECRET-ENVDB-TEXT')), false);
      } finally {
        audit.close();
      }
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite 审计：成功只产生一行 outcome=success', async () => {
  await withSqliteAudit(async (audit) => {
    await withServer(
      (req, res) => {
        req.resume();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(okBody('hello'));
      },
      async (base) => {
        assert.equal(await makeLlm(base, { auditEgress: audit })('prompt', { system: 's' }), 'hello');
        const rows = audit.list();
        assert.equal(rows.length, 1);
        assert.equal(rows[0].outcome, 'success');
        assert.equal(rows[0].errorCode, null);
        assert.equal(typeof rows[0].finishedAt, 'number');
      }
    );
  });
});

test('结果审计失败：按 LLM_EGRESS_BLOCKED 中止，不把“发了但不可查”当成功', async () => {
  await withSqliteAudit(async (audit) => {
    const originalFinish = audit.finishAttempt;
    audit.finishAttempt = () => {
      throw new Error('result sink down');
    };
    try {
      await withServer(
        (req, res) => {
          req.resume();
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(okBody('hello'));
        },
        async (base, state) => {
          await assert.rejects(
            () => makeLlm(base, { auditEgress: audit })('prompt', { system: 's' }),
            (err) => {
              assert.equal(err.code, 'LLM_EGRESS_BLOCKED');
              assert.match(err.message, /结果审计失败/);
              return true;
            }
          );
          assert.equal(state.hits, 1, '请求已发出，但结果不可查时必须报错');
        }
      );
    } finally {
      audit.finishAttempt = originalFinish;
    }
  });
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

test('发送体白名单：只含 model/messages/temperature，不含任何扩展字段', async () => {
  let seen = null;
  await withServer(
    (req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        seen = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(okBody('ok'));
      });
    },
    async (base) => {
      await makeLlm(base)('prompt', { system: 'system', tools: ['x'], metadata: { a: 1 } });
      assert.deepEqual(Object.keys(seen).sort(), ['messages', 'model', 'temperature']);
      assert.deepEqual(seen.messages.map((m) => m.role), ['system', 'user']);
      assert.equal(seen.metadata, undefined);
      assert.equal(seen.tools, undefined);
    }
  );
});

test('llm_egress 审计：每次尝试都记录 policyId/policyHash/inputSha256/attempt，且不含正文', async () => {
  const audit = [];
  await withServer(
    (req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(okBody('hello'));
    },
    async (base) => {
      const llm = makeLlm(base, { auditEgress: (record) => audit.push(record) });
      await llm('SECRET-USER-TEXT', { system: 'system' });
      assert.equal(audit.length, 1);
      assert.equal(audit[0].action, 'llm_egress');
      assert.equal(audit[0].policyId, 'policy-test-1');
      assert.equal(typeof audit[0].policyHash, 'string');
      assert.equal(audit[0].policyHash.length, 64);
      assert.equal(audit[0].inputSha256.length, 64);
      assert.equal(audit[0].attempt, 0);
      assert.equal(JSON.stringify(audit[0]).includes('SECRET-USER-TEXT'), false, '审计不得含正文');
    }
  );
});

test('审计写入失败：阻止发送（0 次网络请求）', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(okBody('hello'));
    },
    async (base, state) => {
      const llm = makeLlm(base, {
        auditEgress: () => {
          throw new Error('disk full');
        },
      });
      await assert.rejects(() => llm('prompt', { system: 's' }), (err) => {
        assert.equal(err.code, 'LLM_EGRESS_BLOCKED');
        return true;
      });
      assert.equal(state.hits, 0, '审计失败时绝不能发出数据');
    }
  );
});

// ── SQLite 持久 llm_egress：发送前 attempt + 结束后回填结果 ──────

test('SQLite 审计：重试成功依次记录 retry/retry/success，且不落正文', async () => {
  await withSqliteAudit(async (audit, dbPath) => {
    await withServer(
      (req, res, state) => {
        req.resume();
        if (state.hits <= 2) {
          res.writeHead(500, { 'content-type': 'text/plain' });
          res.end('upstream error with SECRET-UPSTREAM-BODY');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(okBody('hello'));
      },
      async (base, state) => {
        const llm = makeLlm(base, { auditEgress: audit });
        const out = await llm('SECRET-USER-TEXT', { system: 'SECRET-SYSTEM-TEXT' });
        assert.equal(out, 'hello');
        assert.equal(state.hits, 3);

        const rows = audit.list();
        assert.equal(rows.length, 3, '每次尝试一行，重试不得合并或丢失');
        assert.deepEqual(rows.map((row) => row.attempt), [0, 1, 2]);
        assert.deepEqual(rows.map((row) => row.outcome), ['retry', 'retry', 'success']);
        assert.deepEqual(rows.map((row) => row.errorCode), ['HTTP_500', 'HTTP_500', null]);
        assert.equal(new Set(rows.map((row) => row.inputSha256)).size, 1, '同一份输入哈希必须一致');
        for (const row of rows) {
          assert.equal(row.policyId, 'policy-test-1');
          assert.match(row.policyHash, /^[0-9a-f]{64}$/);
          assert.match(row.inputSha256, /^[0-9a-f]{64}$/);
          assert.equal(row.endpointHost, '127.0.0.1');
          assert.equal(typeof row.startedAt, 'number');
          assert.equal(typeof row.finishedAt, 'number');
        }

        const columns = audit.columns();
        assert.deepEqual([...columns].sort(), [...LLM_EGRESS_COLUMNS].sort());
        for (const forbidden of ['prompt', 'system', 'messages', 'body', 'text', 'content']) {
          assert.equal(columns.includes(forbidden), false, `审计表不得有正文列：${forbidden}`);
        }

        const bytes = fs.readFileSync(dbPath);
        for (const secret of ['SECRET-USER-TEXT', 'SECRET-SYSTEM-TEXT', 'SECRET-UPSTREAM-BODY']) {
          assert.equal(bytes.includes(Buffer.from(secret)), false, `SQLite 审计文件不得包含正文：${secret}`);
        }
      }
    );
  });
});

test('SQLite 审计：4xx 失败只记一行 failure + HTTP 状态码摘要', async () => {
  await withSqliteAudit(async (audit) => {
    await withServer(
      (req, res) => {
        req.resume();
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end('bad request: SECRET-USER-TEXT');
      },
      async (base, state) => {
        await assert.rejects(() => makeLlm(base, { auditEgress: audit })('prompt', { system: 's' }), /HTTP 400/);
        assert.equal(state.hits, 1);
        const rows = audit.list();
        assert.equal(rows.length, 1);
        assert.equal(rows[0].outcome, 'failure');
        assert.equal(rows[0].errorCode, 'HTTP_400');
        assert.equal(rows[0].errorSummary, 'HTTP_400');
        assert.equal(JSON.stringify(rows[0]).includes('SECRET-USER-TEXT'), false);
      }
    );
  });
});

test('SQLite 审计写入失败（库已关闭）：阻止外发，0 次网络请求', async () => {
  await withSqliteAudit(async (audit) => {
    audit.close();
    await withServer(
      (req, res) => {
        req.resume();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(okBody('hello'));
      },
      async (base, state) => {
        const llm = makeLlm(base, { auditEgress: audit });
        await assert.rejects(() => llm('prompt', { system: 's' }), (err) => {
          assert.equal(err.code, 'LLM_EGRESS_BLOCKED');
          assert.match(err.message, /阻止发送/);
          return true;
        });
        assert.equal(state.hits, 0, 'SQLite 审计写失败时绝不能发出数据');
      }
    );
  });
});

test('no-egress：LLM 默认关闭时不审计、不联网、不读 key', async () => {
  await withSqliteAudit(async (audit) => {
    const llm = createOpenCodeLlm({
      enabled: false,
      keyPath: 'Z:/definitely-not-exist.key',
      auditEgress: audit,
    });
    await assert.rejects(() => llm('SECRET-USER-TEXT', { system: 's' }), (err) => {
      assert.equal(err.code, 'LLM_DISABLED');
      return true;
    });
    assert.deepEqual(audit.list(), [], '未开启外联时不得产生 llm_egress 记录');
  });
});

test('默认 off：即使设置了 UMEM_LLM_EGRESS_DB 也不创建审计库、不联网', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-egress-off-'));
  const dbPath = path.join(dir, 'should-not-exist.db');
  try {
    await withEnv({
      UMEM_LLM_EGRESS_DB: dbPath,
      UMEM_LLM_EGRESS_LOG: undefined,
      UMEM_LLM_EGRESS_ALLOW_JSONL: undefined,
    }, async () => {
      await withServer(
        (req, res) => {
          req.resume();
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(okBody('must-not-happen'));
        },
        async (base, state) => {
          const llm = createOpenCodeLlm({
            enabled: false,
            endpoint: base,
            keyPath: 'Z:/definitely-not-exist.key',
          });
          await assert.rejects(() => llm('prompt', { system: 's' }), (err) => {
            assert.equal(err.code, 'LLM_DISABLED');
            return true;
          });
          assert.equal(state.hits, 0);
          assert.equal(fs.existsSync(dbPath), false, '默认 off 不得因 env 创建审计库');
        }
      );
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retentionPolicy：retentionDays/trainingUse/endpointHost 非法都在创建期失败', () => {
  const cases = [
    { retentionDays: -1 },
    { trainingUse: 'yes' },
    { endpointHost: 'https://api.example.com/v1' }, // egress-allow: api.example.com — invalid policy host (negative test)
    { provider: '' },
  ];
  for (const extra of cases) {
    assert.throws(
      () => createOpenCodeLlm({
        enabled: true,
        endpoint: 'http://127.0.0.1:1/v1',
        keyPath: KEY_PATH,
        retentionPolicy: policyFor('127.0.0.1', extra),
      }),
      (err) => {
        assert.equal(err.code, 'LLM_RETENTION_POLICY_INVALID', JSON.stringify(extra));
        return true;
      }
    );
  }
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
