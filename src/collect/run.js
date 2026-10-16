import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createOneBotClient } from './onebot.js';
import { segmentsToText } from './segments.js';
import { appendMessage, readMessages, pruneByAge } from './store-log.js';
import { recordsToMessages } from './convert.js';
import { createOpenCodeLlm } from '../extract/llm.js';
import { extractImpressions } from '../extract/extract.js';
import { ImpressionStore } from '../memory/index.js';

const CONFIG_PATH = 'D:/dsh/qq-bridge/config.json';
const LOG_PATH = 'D:/dsh/微信桥接/state/qq-messages.jsonl';
const DB_PATH = 'D:/dsh/微信桥接/state/impressions.db';

const DEFAULT_HTTP_URL = 'http://127.0.0.1:3000';
const DEFAULT_WS_URL = 'ws://127.0.0.1:3001';
const DEFAULT_SELF_ID = '1540754935';
const DEFAULT_SELF_NAME = '大肥鱼';

function ensureDir(filePath) {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

function loadConfig() {
  if (!existsSync(CONFIG_PATH)) return {};
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function getClientOpts(config = loadConfig()) {
  const snow = config?.snowluma ?? {};
  const accessToken = snow.accessToken;
  if (!accessToken) {
    throw new Error(`配置文件中缺少 snowluma.accessToken：${CONFIG_PATH}`);
  }
  return {
    httpUrl: snow.httpUrl || DEFAULT_HTTP_URL,
    wsUrl: snow.wsUrl || DEFAULT_WS_URL,
    accessToken,
  };
}

function parseOnly(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const set = new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
  return set.size > 0 ? set : null;
}

function sanitizeFileName(peer) {
  return peer.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const cmd = args[0];
  const options = Object.create(null);
  const positional = [];

  for (let i = 1; i < args.length; i += 1) {
    const a = args[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith('--')) {
        options[key] = next;
        i += 1;
      } else {
        options[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { cmd, options, positional };
}

function printUsage() {
  console.log(`
用法：
  node run.js collect [--minutes N] [--only peer,peer]
  node run.js extract --peer <peer> [--out <md>] [--target <名字>]
  node run.js peers
  node run.js stats
`.trim());
}

/**
 * 采集消息。
 * 关键决策：
 *   - 先拉取 self/群/好友信息再 start()，避免 WS 事件到达时还没有名字映射。
 *   - 日志只打印会话名、发送者名、长度，绝不打印消息正文。
 *   - SIGINT 时先 stop() 客户端再退出，避免 WS 异常。
 */
export async function collectCmd(options = {}) {
  const logPath = options.logPath ?? LOG_PATH;
  const minutes = Math.max(0.1, Number(options.minutes ?? 30));
  const onlySet = parseOnly(options.only);

  ensureDir(logPath);

  const client =
    options.client ?? createOneBotClient(getClientOpts(loadConfig()));

  const groupMap = new Map();
  const friendMap = new Map();
  let selfId = DEFAULT_SELF_ID;
  let selfName = DEFAULT_SELF_NAME;
  let total = 0;
  const peerCounts = new Map();

  client.onEvent((event) => {
    if (event?.post_type !== 'message') return;

    let peer;
    let peerName;
    let senderId;
    let senderName;
    let self = false;

    if (event.message_type === 'group') {
      const gid = String(event.group_id);
      peer = `group:${gid}`;
      peerName = groupMap.get(gid) ?? gid;
      const sender = event.sender || {};
      senderId = String(sender.user_id ?? event.user_id ?? gid);
      senderName = sender.card || sender.nickname || senderId;
      self = senderId === selfId;
    } else if (event.message_type === 'private') {
      const uid = String(event.user_id);
      peer = `private:${uid}`;
      const f = friendMap.get(uid);
      peerName = f?.remark || f?.nickname || uid;
      const sender = event.sender || {};
      senderId = String(sender.user_id ?? event.user_id ?? uid);
      senderName = sender.nickname || uid;
      self = senderId === selfId;
    } else {
      return;
    }

    if (onlySet && !onlySet.has(peer)) return;

    const ts =
      typeof event.time === 'number' ? event.time * 1000 : Date.now();
    const text = segmentsToText(event.message);

    const record = {
      ts,
      peer,
      peerName,
      senderId,
      senderName,
      self,
      text,
      messageId: event.message_id ?? null,
    };

    appendMessage(logPath, record);

    total += 1;
    peerCounts.set(peer, (peerCounts.get(peer) ?? 0) + 1);

    // 隐私：不打印 text
    console.log(
      `[collect] ${peer}(${peerName}) ${self ? '自己' : senderName} #${total}`
    );
  });

  // 先拿元信息
  try {
    const selfInfo = await client.getSelfInfo();
    if (selfInfo?.user_id != null) {
      selfId = String(selfInfo.user_id);
    }
    if (selfInfo?.nickname) {
      selfName = selfInfo.nickname;
    }
  } catch {
    // 用默认值继续
  }

  try {
    const groups = await client.getGroupList();
    for (const g of groups) {
      groupMap.set(String(g.group_id), g.group_name || String(g.group_id));
    }
  } catch {
    // 缺失群名时用 id 兜底
  }

  try {
    const friends = await client.getFriendList();
    for (const f of friends) {
      friendMap.set(String(f.user_id), {
        nickname: f.nickname || String(f.user_id),
        remark: f.remark || null,
      });
    }
  } catch {
    // 缺失好友名时用 id 兜底
  }

  if (onlySet) {
    console.log(`[collect] 仅采集指定会话：${[...onlySet].join(', ')}`);
  } else {
    console.log('[collect] 采集所有会话（可用 --only 限制）');
  }
  console.log(
    `[collect] 运行 ${minutes} 分钟，self=${selfId}(${selfName})，落盘 ${logPath}`
  );

  await client.start();

  let finish;
  const done = new Promise((resolve) => {
    finish = resolve;
  });
  const timer = setTimeout(finish, minutes * 60 * 1000);

  let exiting = false;
  const onSigint = async () => {
    if (exiting) return;
    exiting = true;
    clearTimeout(timer);
    console.log('\n[collect] 收到退出信号，关闭连接...');
    try {
      await client.stop();
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.on('SIGINT', onSigint);

  await done;
  exiting = true;
  clearTimeout(timer);
  process.off('SIGINT', onSigint);
  await client.stop();

  console.log(`[collect] 结束，共 ${total} 条`);
  if (peerCounts.size > 0) {
    console.log('[collect] 各会话计数：');
    for (const [peer, count] of peerCounts) {
      console.log(`  ${peer}: ${count}`);
    }
  }
}

/**
 * 列出可用的群和好友。
 */
export async function peersCmd(options = {}) {
  const client =
    options.client ?? createOneBotClient(getClientOpts(loadConfig()));

  const self = await client.getSelfInfo().catch(() => ({}));
  console.log(`自己：${self.user_id ?? 'unknown'}(${self.nickname ?? 'unknown'})`);

  const groups = await client.getGroupList().catch(() => []);
  console.log(`\n群（${groups.length}）：`);
  for (const g of groups) {
    console.log(`  group:${g.group_id} ${g.group_name ?? ''}`);
  }

  const friends = await client.getFriendList().catch(() => []);
  console.log(`\n好友（${friends.length}）：`);
  for (const f of friends) {
    const name = f.remark || f.nickname || String(f.user_id);
    console.log(`  private:${f.user_id} ${name}`);
  }
}

/**
 * 显示 JSONL 统计。
 */
export async function statsCmd(options = {}) {
  const logPath = options.logPath ?? LOG_PATH;
  const { records, badLines } = readMessages(logPath);

  const peerCounts = new Map();
  for (const r of records) {
    const peer = r.peer ?? 'unknown';
    peerCounts.set(peer, (peerCounts.get(peer) ?? 0) + 1);
  }

  console.log(`日志：${logPath}`);
  console.log(`总记录：${records.length}，坏行：${badLines}`);
  if (peerCounts.size > 0) {
    console.log('各会话计数：');
    for (const [peer, count] of peerCounts) {
      console.log(`  ${peer}: ${count}`);
    }
  }
}

/**
 * 从 JSONL 抽取印象并生成报告。
 * 关键决策：
 *   - 默认 targetName 取该会话在记录里的 peerName；可用 --target 覆盖。
 *   - selfName 从记录中 self=true 的第一条取，fallback 为默认昵称。
 *   - 使用 ../memory/ 的 ImpressionStore 完成入库与报告渲染。
 */
export async function extractCmd(options = {}) {
  const peer = options.peer;
  if (!peer) {
    console.error('缺少 --peer');
    printUsage();
    process.exit(1);
  }

  const logPath = options.logPath ?? LOG_PATH;
  const dbPath = options.dbPath ?? DB_PATH;
  const out =
    options.out ??
    `D:/dsh/微信桥接/state/report-${sanitizeFileName(peer)}.md`;

  ensureDir(dbPath);
  ensureDir(out);

  const { records } = readMessages(logPath);
  const filtered = records.filter((r) => r && r.peer === peer).sort((a, b) => a.ts - b.ts);

  if (filtered.length === 0) {
    console.log(`[extract] ${peer} 没有记录，跳过`);
    return;
  }

  const peerName = filtered[0].peerName ?? peer;
  const targetName = options.target ?? peerName;

  const selfRecord = filtered.find((r) => r.self === true);
  const selfName = selfRecord?.senderName ?? DEFAULT_SELF_NAME;
  // ★ 自己的 QQ 号也要算「自己的称呼」。
  //   实测 bug：OneBot 把群里的 @ 渲染成 `@<QQ号>`（不是昵称），
  //   所以只传昵称时，filter 的 mentionsSelf 永远匹配不到
  //   「@1540754935 你说呢」这类消息 ⇒ 群里 @ 机器人的评价会被整体漏掉。
  const selfId = selfRecord?.senderId
    ?? filtered.find((r) => r.selfId)?.selfId
    ?? DEFAULT_SELF_ID;
  const selfNames = [...new Set([selfName, String(selfId)])];

  const [{ messages, context }] = recordsToMessages(filtered, {
    peer,
    selfName,
  });

  const llm = options.llm ?? createOpenCodeLlm();
  const store = options.store ?? new ImpressionStore({ dbPath });

  try {
    const result = await extractImpressions(messages, {
      llm,
      targetName,
      selfNames,
      store,
      sourcePeer: peer,
      context,
    });

    console.log(
      `[extract] ${peer} 候选窗口=${result.candidates} LLM调用=${result.llmCalls} 抽取=${result.extracted} 接受=${result.accepted} 拒绝=${result.rejected.length} 修复=${result.repaired}`
    );

    const persona = store.buildPersona({ minPeers: 1 });
    const report = store.renderReport(persona);
    writeFileSync(out, report, 'utf8');
    console.log(`[extract] 报告已写出：${out}`);
  } finally {
    store.close();
  }
}

async function main() {
  const { cmd, options } = parseArgs(process.argv);

  switch (cmd) {
    case 'collect':
      await collectCmd(options);
      break;
    case 'extract':
      await extractCmd(options);
      break;
    case 'peers':
      await peersCmd(options);
      break;
    case 'stats':
      await statsCmd(options);
      break;
    case 'prune':
      // 内部/手动命令：按默认 30 天清理
      await pruneByAge(options.logPath ?? LOG_PATH);
      break;
    default:
      printUsage();
      process.exit(1);
  }
}

// ★ 只有「被直接执行」时才跑 main()。
//   实测 bug：不加这个判断时，任何 `import { extractCmd } from './run.js'`
//   都会连带触发 main()，于是在测试脚本里打印 usage 并 exit(1)。
function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main().catch((err) => {
    console.error(`[run] 失败：${err.message}`);
    process.exit(1);
  });
}
