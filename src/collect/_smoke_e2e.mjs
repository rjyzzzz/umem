// 第 4 步完整集成测试：
// JSONL 记录 → convert → extract（桩 LLM）→ 印象库 → 报告
// 用的是 run.js 真实导出的 extractCmd，只把 llm/store/logPath 换成测试用的
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync, existsSync, readFileSync } from 'node:fs';
import { appendMessage, readMessages } from './store-log.js';
import { extractCmd } from './run.js';
import { createStubLlm } from '../extract/llm.js';

let pass = 0, fail = 0;
const check = (n, fn) => { try { fn(); console.log(`  ✅ ${n}`); pass++; } catch (e) { console.log(`  ❌ ${n}: ${e.message}`); fail++; } };

const stamp = Date.now();
const LOG = join(tmpdir(), `collect-e2e-${stamp}.jsonl`);
const DB = join(tmpdir(), `collect-e2e-${stamp}.db`);
const OUT = join(tmpdir(), `collect-e2e-${stamp}.md`);
const PEER = 'group:971947530';

// 造数据：一个群，3 个发言人，含 1 条自己发的
const base = Date.UTC(2026, 8, 25, 4, 0, 0);   // 本地时间 12:00
const seed = [
  { ts: base,       senderId: '2', senderName: '张三', self: false, text: '你这人就是太较真了，一点小事都要抠到底' },
  { ts: base + 60e3, senderId: '1540754935', senderName: '大肥鱼', self: true, text: '哈哈被你说中了' },
  { ts: base + 300e3, senderId: '3', senderName: '李四', self: false, text: '你最近怎么老是熬夜啊，看着都替你觉得累' },
  { ts: base + 600e3, senderId: '4', senderName: '王五', self: false, text: '他人挺靠谱的，有事找他从来不推脱' },
];
for (const s of seed) {
  appendMessage(LOG, { ...s, peer: PEER, peerName: '华沙条约总部指挥基地', messageId: Math.random() });
}

// 桩 LLM：返回 3 条合法 + 1 条编造 evidence
const stub = createStubLlm([
  JSON.stringify({
    impressions: [
      { statement: '张三认为目标人物太较真', dimension: 'personality', polarity: 'neutral',
        evidence: '你这人就是太较真了', confidence: 0.9, spontaneity: 'spontaneous' },
      { statement: '李四认为目标人物经常熬夜', dimension: 'habit', polarity: 'negative',
        evidence: '你最近怎么老是熬夜啊', confidence: 0.85, spontaneity: 'spontaneous' },
      { statement: '王五认为目标人物很靠谱', dimension: 'personality', polarity: 'positive',
        evidence: '他人挺靠谱的', confidence: 0.9, spontaneity: 'spontaneous' },
      // 编造：原文里没有
      { statement: '有人觉得目标人物很有钱', dimension: 'ability', polarity: 'positive',
        evidence: '这家伙超有钱的', confidence: 0.8, spontaneity: 'spontaneous' },
    ],
  }),
]);

console.log('=== 第 4 步集成测试 ===\n');

try {
  // 抑制 extractCmd 的日志噪音
  const origLog = console.log;
  console.log = () => {};
  await extractCmd({ peer: PEER, logPath: LOG, dbPath: DB, out: OUT, llm: stub, target: '大肥鱼' });
  console.log = origLog;

  check('① 报告文件已生成', () => {
    if (!existsSync(OUT)) throw new Error('报告不存在');
    const md = readFileSync(OUT, 'utf8');
    if (!md.includes('他人印象报告')) throw new Error('报告内容不对');
    console.log(`     报告 ${md.length} 字符`);
  });

  check('② 印象库文件已生成', () => {
    if (!existsSync(DB)) throw new Error('数据库不存在');
  });

  check('③ ★ 入库 3 条（编造的那条被拒）', async () => {
    const { ImpressionStore } = await import('../memory/index.js');
    const s = new ImpressionStore({ dbPath: DB });
    const rows = s._store.db.prepare("SELECT * FROM impression WHERE status='active'").all();
    s.close();
    if (rows.length !== 3) throw new Error(`应入库 3 条，实际 ${rows.length}`);
    console.log(`     入库 ${rows.length} 条`);
  });

  check('④ ★ 来源归属正确（3 个不同发言人）', async () => {
    const { ImpressionStore } = await import('../memory/index.js');
    const s = new ImpressionStore({ dbPath: DB });
    const peers = s._store.db.prepare("SELECT DISTINCT source_peer AS p FROM impression").all();
    s.close();
    const names = peers.map((r) => r.p).sort();
    if (names.length !== 3) throw new Error(`应有 3 个来源，实际 ${names.length}: ${names.join(',')}`);
    console.log(`     来源: ${names.join('、')}`);
  });

  check('⑤ ★ 入库的 evidence 全部可溯源到 raw', async () => {
    const { ImpressionStore } = await import('../memory/index.js');
    const s = new ImpressionStore({ dbPath: DB });
    const rows = s._store.db.prepare("SELECT evidence FROM impression WHERE status='active'").all();
    s.close();
    const { records } = readMessages(LOG);
    const allRaw = records.map((r) => `${r.senderName}\n${r.text}`).join('\n');
    for (const r of rows) {
      // 直接在原始 text 里找（raw 格式是 "名字 时间\n正文"）
      const found = records.some((rec) => rec.text.includes(r.evidence));
      if (!found) throw new Error(`evidence 无法溯源: ${JSON.stringify(r.evidence)}`);
    }
    console.log(`     ${rows.length} 条 evidence 全部可溯源 ✓`);
  });

  check('⑥ 报告里含来源人数与证据', () => {
    const md = readFileSync(OUT, 'utf8');
    if (!md.includes('来源人数')) throw new Error('缺来源人数');
    if (!md.includes('较真')) throw new Error('缺证据原文');
  });
} finally {
  for (const f of [LOG, DB, OUT, DB + '-wal', DB + '-shm']) {
    if (existsSync(f)) rmSync(f, { force: true });
  }
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
