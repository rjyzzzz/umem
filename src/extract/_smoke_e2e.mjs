// 全链路端到端验证：聊天文本 → 分段 → 过滤 → 桩LLM抽取 → evidence校验 → 入印象库
// ★ 零网络：LLM 用桩函数。这是「用假数据验证方法有效」这一步。
import { readFileSync } from 'node:fs';
import { segment } from './segment.js';
import { extractImpressions } from './extract.js';
import { createStubLlm } from './llm.js';
import { ImpressionStore } from '../memory/index.js';

let pass = 0, fail = 0;
const check = (n, fn) => { try { fn(); console.log(`  ✅ ${n}`); pass++; } catch (e) { console.log(`  ❌ ${n}: ${e.message}`); fail++; } };

const txt = readFileSync(new URL('./fixtures/sample-chat.txt', import.meta.url), 'utf8');
const msgs = segment(txt, { selfNames: ['我', '大肥鱼'] });
console.log(`=== 输入：${msgs.length} 条消息（${msgs.filter(m=>m.role==='self').length} 条 self / ${msgs.filter(m=>m.role==='other').length} 条 other）===\n`);

// 桩 LLM：模拟真实 LLM 返回，故意混入 1 条编造 evidence + 1 条非法 dimension
const stub = createStubLlm([
  JSON.stringify({
    impressions: [
      // ① 合法：evidence 是真实原文片段
      { statement: '他认为目标人物做事很较真', dimension: 'personality', polarity: 'neutral',
        evidence: '你这人就是太较真了', confidence: 0.9, spontaneity: 'spontaneous' },
      // ② 合法但 evidence 被改写了一点（原文是「老是熬夜」，这里写「经常熬夜」）→ 应被模糊修复
      { statement: '她觉得目标人物经常熬夜', dimension: 'habit', polarity: 'negative',
        evidence: '你最近怎么老是熬夜啊', confidence: 0.85, spontaneity: 'spontaneous' },
      // ③ ★ 编造：原文里根本没有这句话 → 必须被拒
      { statement: '他说目标人物很有钱', dimension: 'ability', polarity: 'positive',
        evidence: '你这人真有钱啊兄弟', confidence: 0.9, spontaneity: 'spontaneous' },
      // ④ ★ 非法 dimension → 必须被拒
      { statement: '他说目标人物不错', dimension: '不存在的维度', polarity: 'positive',
        evidence: '他人挺靠谱的', confidence: 0.8, spontaneity: 'spontaneous' },
    ],
  }),
]);

const store = new ImpressionStore({ dbPath: ':memory:' });
store.addParticipant({ peerId: 'peer:张三', display: '张三' });

const res = await extractImpressions(msgs, {
  llm: stub,
  targetName: '大肥鱼',
  selfNames: ['我', '大肥鱼'],
  store,
  sourcePeer: 'peer:张三',
  context: 'private_chat',
});

console.log('=== 抽取结果 ===');
console.log(`  候选窗口   : ${res.candidates}`);
console.log(`  LLM 调用   : ${res.llmCalls}`);
console.log(`  抽取条数   : ${res.extracted}`);
console.log(`  接受       : ${res.accepted}`);
console.log(`  evidence修复: ${res.repaired}`);
console.log(`  拒绝       : ${res.rejected.length}`);
for (const r of res.rejected) {
  console.log(`      - [${r.reason}] ${JSON.stringify(r.impression?.statement ?? r.impression)}`);
}
console.log(`  错误       : ${res.errors.length ? res.errors.join(' | ') : '无'}`);
console.log(`  入库 id    : ${JSON.stringify(res.stored)}`);

console.log('\n=== 断言 ===');
check('LLM 被调用', () => { if (res.llmCalls === 0) throw new Error('没调用 LLM'); });
check('抽取出 4 条', () => { if (res.extracted !== 4) throw new Error(`extracted=${res.extracted}`); });
check('★ 编造的 evidence 被拒绝', () => {
  const hit = res.rejected.some((r) => /evidence/.test(r.reason));
  if (!hit) throw new Error('编造的 evidence 竟然没被拒！');
});
check('★ 非法 dimension 被拒绝', () => {
  const hit = res.rejected.some((r) => /invalid-dimension/.test(r.reason));
  if (!hit) throw new Error('非法 dimension 竟然没被拒！');
});
check('接受 2 条（合法的那两条）', () => { if (res.accepted !== 2) throw new Error(`accepted=${res.accepted}，期望 2`); });
check('未抛异常到调用方（每窗口独立 try/catch）', () => { if (!Array.isArray(res.errors)) throw new Error('errors 不是数组'); });

check('★ 入库的 evidence 全部能在原文里找到（最终安全保证）', () => {
  // ★ 注意：来源归属已改为「按 evidence 反查真实发言人」，
  //   所以不能再按传入的 sourcePeer 查，要查全部印象。
  const rows = store._store.db.prepare("SELECT * FROM impression WHERE status='active'").all();
  if (rows.length === 0) throw new Error('没入库');
  for (const r of rows) {
    if (!txt.includes(r.evidence)) {
      throw new Error(`★ 违规！入库的 evidence 不在原文中: ${JSON.stringify(r.evidence)}`);
    }
  }
  console.log(`     入库 ${rows.length} 条，evidence 全部可溯源 ✓`);
  for (const r of rows) console.log(`     - [${r.source_peer}] [${r.dimension}/${r.polarity}] ${r.statement}  ← 「${r.evidence}」`);
});

check('★ 来源归属正确：不同发言人算作不同来源', () => {
  const rows = store._store.db.prepare("SELECT DISTINCT source_peer AS p FROM impression").all();
  if (rows.length < 2) {
    throw new Error(`只识别出 ${rows.length} 个来源，说明来源归属没生效`);
  }
  console.log(`     识别出 ${rows.length} 个不同来源: ${rows.map((r) => r.p).join('、')}`);
});

check('画像能构建', () => {
  const p = store.buildPersona();
  if (!p || p.impressionCount === 0) throw new Error('画像为空');
  console.log(`     画像：${p.impressionCount} 条印象 / ${p.peerCount} 个来源 / ${p.clusters.length} 个聚类`);
});

check('报告能渲染', () => {
  const md = store.renderReport(store.buildPersona());
  if (!md.includes('他人印象报告')) throw new Error('报告格式不对');
  console.log(`     报告 ${md.length} 字符`);
});

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
store.close();
process.exit(fail === 0 ? 0 : 1);
