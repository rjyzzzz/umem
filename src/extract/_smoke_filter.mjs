// 验证 filter.js 的候选筛选
import { segment } from './segment.js';
import { selectCandidates } from './filter.js';
import { readFileSync } from 'node:fs';

const txt = readFileSync(new URL('./fixtures/sample-chat.txt', import.meta.url), 'utf8');
const msgs = segment(txt, { selfNames: ['我', '大肥鱼'] });
const cands = selectCandidates(msgs, { selfNames: ['我', '大肥鱼'] });

console.log('=== filter.js 候选筛选 ===\n');
console.log(`总消息 ${msgs.length} 条 → 候选窗口 ${cands.length} 个\n`);

for (const c of cands) {
  const texts = c.messages.map((m) => `${m.speaker ?? '?'}: ${m.text.slice(0, 26).replace(/\n/g, '⏎')}`);
  console.log(`  [${c.reason}] ${c.messages.length} 条消息`);
  for (const t of texts) console.log(`      ${t}`);
}

let pass = 0, fail = 0;
const check = (n, fn) => { try { fn(); console.log(`  ✅ ${n}`); pass++; } catch (e) { console.log(`  ❌ ${n}: ${e.message}`); fail++; } };

console.log('\n=== 断言 ===');
check('有候选产出', () => { if (cands.length === 0) throw new Error('0 个候选'); });
check('★ 张三的评价被选中', () => {
  const hit = cands.some((c) => c.messages.some((m) => m.text.includes('太较真了')));
  if (!hit) throw new Error('漏掉了张三的评价');
});
check('★ 李四（只有时间格式）的评价被选中', () => {
  const hit = cands.some((c) => c.messages.some((m) => m.text.includes('老是熬夜')));
  if (!hit) throw new Error('漏掉了李四的评价（时间格式解析 bug 的连带影响）');
});
check('★ 群里孙八提到「大肥鱼」被选中', () => {
  const hit = cands.some((c) => c.messages.some((m) => m.text.includes('方案写得真不错')));
  if (!hit) throw new Error('漏掉了群聊里提到大肥鱼的消息');
});
check('★ 周九的「他人挺靠谱」被选中', () => {
  const hit = cands.some((c) => c.messages.some((m) => m.text.includes('挺靠谱')));
  if (!hit) throw new Error('漏掉了周九的评价');
});
check('候选窗口内消息不重复', () => {
  for (const c of cands) {
    const ids = c.messages.map((m) => m.index);
    if (new Set(ids).size !== ids.length) throw new Error('窗口内有重复消息');
  }
});
check('窗口内按 index 升序', () => {
  for (const c of cands) {
    const ids = c.messages.map((m) => m.index);
    for (let i = 1; i < ids.length; i++) if (ids[i] <= ids[i - 1]) throw new Error('未升序');
  }
});
check('空输入不崩', () => {
  if (selectCandidates([], {}).length !== 0) throw new Error('空输入应返回 []');
});

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
