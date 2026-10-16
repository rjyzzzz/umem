// 真实 LLM 验证：用 OpenCode Go 的 deepseek-v4.1-flash 真的抽一次
// 这一步验证「方法是否有效」——桩测试只能证明流程通，真实模型才能证明抽取质量。
import { readFileSync } from 'node:fs';
import { segment } from './segment.js';
import { extractImpressions } from './extract.js';
import { createOpenCodeLlm } from './llm.js';
import { ImpressionStore } from '../memory/index.js';

const MODEL = process.argv[2] ?? 'deepseek-v4.1-flash';
console.log(`=== 真实 LLM 验证（model=${MODEL}）===\n`);

const txt = readFileSync(new URL('./fixtures/sample-chat.txt', import.meta.url), 'utf8');
const msgs = segment(txt, { selfNames: ['我', '大肥鱼'] });
console.log(`输入：${msgs.length} 条消息`);

const llm = createOpenCodeLlm({ model: MODEL });
const store = new ImpressionStore({ dbPath: ':memory:' });

const t0 = Date.now();
let res;
try {
  res = await extractImpressions(msgs, {
    llm,
    targetName: '大肥鱼',
    selfNames: ['我', '大肥鱼'],
    store,
    sourcePeer: 'peer:真实测试',
    context: 'private_chat',
  });
} catch (e) {
  console.log(`\n❌ 调用失败：${e.message}`);
  process.exit(2);
}
const secs = ((Date.now() - t0) / 1000).toFixed(1);

console.log(`\n=== 结果（耗时 ${secs}s）===`);
console.log(`  LLM 调用   : ${res.llmCalls}`);
console.log(`  抽取条数   : ${res.extracted}`);
console.log(`  接受       : ${res.accepted}`);
console.log(`  evidence修复: ${res.repaired}`);
console.log(`  拒绝       : ${res.rejected.length}`);
for (const r of res.rejected) {
  console.log(`      - [${r.reason}] ${String(r.impression?.statement ?? '').slice(0, 40)}`);
}
console.log(`  错误       : ${res.errors.length ? res.errors.join(' | ').slice(0, 200) : '无'}`);

console.log('\n=== 入库的印象（含 evidence 溯源与来源归属）===');
// ★ 来源归属现在是「按 evidence 反查真实发言人」，所以查全部而不是按传入的 sourcePeer
const rows = store._store.db
  .prepare("SELECT * FROM impression WHERE status='active' ORDER BY source_peer")
  .all();
for (const r of rows) {
  const traceable = txt.includes(r.evidence);
  console.log(`  ${traceable ? '✅' : '❌'} [${r.source_peer}] [${r.dimension}/${r.polarity}] ${r.statement}`);
  console.log(`       证据：「${r.evidence}」  (confidence=${r.confidence}, ${r.spontaneity})`);
}
const peers = [...new Set(rows.map((r) => r.source_peer))];
console.log(`\n  识别出 ${peers.length} 个不同来源：${peers.join('、')}`);

console.log('\n=== 画像报告 ===');
console.log(store.renderReport(store.buildPersona()));

console.log('\n=== 真实性校验 ===');
const bad = rows.filter((r) => !txt.includes(r.evidence));
if (bad.length === 0 && rows.length > 0) {
  console.log(`  ✅ 全部 ${rows.length} 条 evidence 都能在原文中找到`);
} else if (rows.length === 0) {
  console.log('  ⚠️ 一条都没入库（可能模型返回空，或全部被拒）');
} else {
  console.log(`  ❌ ${bad.length} 条 evidence 无法溯源！`);
  process.exit(1);
}
store.close();
