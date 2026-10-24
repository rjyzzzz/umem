// run-config.test.js
// 第三批专项回归：采集入口不再依赖 D:/dsh 与写死的机器人身份。
// 直接 `node src/collect/run-config.test.js` 运行。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCollectConfig, collectCmd, statsCmd } from './run.js';
import { appendMessage } from './store-log.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function fakeClient(overrides = {}) {
  return {
    onEvent() {},
    async getSelfInfo() { return {}; },
    async getGroupList() { return []; },
    async getFriendList() { return []; },
    async start() {},
    async stop() {},
    ...overrides,
  };
}

test('默认配置是相对 cwd 的绝对路径，且不含写死的 D:/dsh', () => {
  const cfg = resolveCollectConfig({}, {});
  const cwd = process.cwd();
  // 断言「由 cwd 推导」而不是「恰好不含 dsh 字样」——cwd 本身可能就在 D:\dsh 下
  assert.equal(cfg.configPath, path.resolve(cwd, 'qq-bridge', 'config.json'));
  assert.equal(cfg.logPath, path.resolve(cwd, 'state', 'qq-messages.jsonl'));
  assert.equal(cfg.dbPath, path.resolve(cwd, 'state', 'impressions.db'));
  assert.equal(cfg.reportDir, path.resolve(cwd, 'state'));
  for (const key of ['configPath', 'logPath', 'dbPath', 'reportDir']) {
    assert.ok(path.isAbsolute(cfg[key]), `${key} 必须是绝对路径`);
  }
  assert.equal(cfg.selfId, null);
  assert.equal(cfg.selfName, null);
});

test('优先级：CLI 参数 > 环境变量 > 默认值', () => {
  const env = {
    UMEM_CONFIG: 'env/config.json',
    UMEM_LOG: 'env/log.jsonl',
    UMEM_DB: 'env/db.sqlite',
    UMEM_REPORT_DIR: 'env/reports',
    UMEM_SELF_ID: '111',
    UMEM_SELF_NAME: '环境昵称',
  };

  const fromEnv = resolveCollectConfig({}, env);
  assert.ok(fromEnv.configPath.endsWith(path.join('env', 'config.json')));
  assert.ok(fromEnv.logPath.endsWith(path.join('env', 'log.jsonl')));
  assert.equal(fromEnv.selfId, '111');
  assert.equal(fromEnv.selfName, '环境昵称');

  const fromCli = resolveCollectConfig(
    { configPath: 'cli/config.json', logPath: 'cli/log.jsonl', selfId: '222' },
    env
  );
  assert.ok(fromCli.configPath.endsWith(path.join('cli', 'config.json')));
  assert.ok(fromCli.logPath.endsWith(path.join('cli', 'log.jsonl')));
  assert.equal(fromCli.selfId, '222', 'CLI 应覆盖环境变量');
  assert.equal(fromCli.selfName, '环境昵称', '未覆盖的项仍用环境变量');
});

test('拿不到机器人身份：collect 必须明确失败，而不是用默认身份继续', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-run-'));
  const savedId = process.env.UMEM_SELF_ID;
  const savedName = process.env.UMEM_SELF_NAME;
  delete process.env.UMEM_SELF_ID;
  delete process.env.UMEM_SELF_NAME;
  try {
    await assert.rejects(
      () =>
        collectCmd({
          client: fakeClient({ getSelfInfo: async () => ({}) }),
          logPath: path.join(dir, 'log.jsonl'),
        }),
      /无法确定机器人自身 QQ 号/
    );
    assert.equal(fs.existsSync(path.join(dir, 'log.jsonl')), false, '失败时不应建出空日志');
  } finally {
    if (savedId !== undefined) process.env.UMEM_SELF_ID = savedId;
    if (savedName !== undefined) process.env.UMEM_SELF_NAME = savedName;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stats 读取指定日志路径（临时目录即可，不依赖 D:/dsh）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-run2-'));
  const logPath = path.join(dir, 'qq-messages.jsonl');
  appendMessage(logPath, {
    ts: 1_700_000_000_000,
    peer: 'group:1',
    senderId: 'qq:2',
    senderName: 'A',
    self: false,
    text: '你好',
    messageId: 'm1',
  });

  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    await statsCmd({ logPath });
  } finally {
    console.log = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  assert.ok(lines.some((l) => l.includes(logPath)), '应打印实际生效的日志路径');
  assert.ok(lines.some((l) => l.includes('总记录：1')), '应读到记录');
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
