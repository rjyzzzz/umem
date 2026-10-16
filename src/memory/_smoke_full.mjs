// _smoke_full.mjs —— 完整链路功能验证（不依赖测试框架）
// 覆盖：写入 → 检索 → 聚类（按人数加权）→ 报告渲染
import { ImpressionStore } from './index.js';

let pass = 0, fail = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ✅ ${name}`); pass++; }
  catch (e) { console.log(`  ❌ ${name}: ${e.message}`); fail++; }
};

const NOW = 1700000000000;
const s = new ImpressionStore({ dbPath: ':memory:', now: () => NOW });

console.log('=== 完整链路验证 ===\n');

// 造数据：3 个人说「较真」，另一个维度 2 正 1 负
s.addParticipant({ peerId: 'peer:A', display: '甲', consentNote: '口头告知' });
s.addParticipant({ peerId: 'peer:B', display: '乙' });
s.addParticipant({ peerId: 'peer:C', display: '丙' });
s.addParticipant({ peerId: 'peer:D', display: '丁' });

const raw1 = '你这人就是太较真了，一点小事都要抠到底';
s.addImpression({ sourcePeer: 'peer:A', statement: '他觉得我做事很较真', dimension: 'personality',
  polarity: 'neutral', evidence: '你这人就是太较真了', context: 'private_chat' }, raw1);
s.addImpression({ sourcePeer: 'peer:B', statement: '他说我这人比较较真', dimension: 'personality',
  polarity: 'neutral', evidence: '比较较真', context: 'group' }, '他这人比较较真，但也不是坏事');
s.addImpression({ sourcePeer: 'peer:C', statement: '她认为我很较真', dimension: 'personality',
  polarity: 'neutral', evidence: '很较真', context: 'private_chat' }, '你真的很较真');

// 维度 ability：2 正 1 负 → 应该进 divergent
s.addImpression({ sourcePeer: 'peer:A', statement: '他觉得我靠谱', dimension: 'ability',
  polarity: 'positive', evidence: '很靠谱', context: 'private_chat' }, '你这人很靠谱');
s.addImpression({ sourcePeer: 'peer:D', statement: '他说我办事可靠', dimension: 'ability',
  polarity: 'positive', evidence: '办事可靠', context: 'private_chat' }, '你办事可靠');
s.addImpression({ sourcePeer: 'peer:B', statement: '他嫌我拖沓', dimension: 'ability',
  polarity: 'negative', evidence: '太拖沓了', context: 'group' }, '你最近太拖沓了');

// ★ 加权测试：A 重复说 5 次同一件事
for (let i = 0; i < 5; i++) {
  s.addImpression({ sourcePeer: 'peer:A', statement: '他说我熬夜', dimension: 'habit',
    polarity: 'negative', evidence: '又熬夜', context: 'private_chat' }, `你怎么又熬夜了 ${i}`);
}

check('stats 统计正确', () => {
  const st = s.stats();
  if (st.total !== 11) throw new Error(`total=${st.total}，期望 11`);
  if (st.peers < 4) throw new Error(`peers=${st.peers}，期望 >=4`);
});

check('★ 2 字中文词检索（考研/靠谱/熬夜）', () => {
  for (const q of ['熬夜', '靠谱', '较真']) {
    const hits = s.search(q);
    if (hits.length === 0) throw new Error(`"${q}" 检索不到`);
  }
});

let persona;
check('buildPersona 可构建', () => {
  persona = s.buildPersona();
  if (!persona || !Array.isArray(persona.clusters)) throw new Error('结构不对');
  if (persona.clusters.length === 0) throw new Error('没有聚类');
});

check('★ 加权正确：A 说 5 次 → peerCount 必须是 1 不是 5', () => {
  const habit = persona.clusters.find((c) => c.dimension === 'habit');
  if (!habit) throw new Error('找不到 habit 聚类');
  if (habit.peerCount !== 1) throw new Error(`peerCount=${habit.peerCount}，期望 1`);
  if (habit.memberCount !== 5) throw new Error(`memberCount=${habit.memberCount}，期望 5`);
  console.log(`     （habit: peerCount=${habit.peerCount}, memberCount=${habit.memberCount} ✓ 加权正确）`);
});

check('★ 3 人同向 → consensus 且 confidence=high', () => {
  const p = persona.clusters.find((c) => c.dimension === 'personality');
  if (!p) throw new Error('找不到 personality 聚类');
  if (p.peerCount !== 3) throw new Error(`peerCount=${p.peerCount}，期望 3`);
  if (p.confidence !== 'high') throw new Error(`confidence=${p.confidence}，期望 high`);
  if (persona.consensus.length === 0) throw new Error('consensus 为空');
});

check('★ 极性冲突（2 正 1 负）→ divergent', () => {
  const ab = persona.clusters.find((c) => c.dimension === 'ability');
  if (!ab) throw new Error('找不到 ability 聚类');
  if (ab.polarity !== 'mixed') throw new Error(`polarity=${ab.polarity}，期望 mixed`);
  if (persona.divergent.length === 0) throw new Error('divergent 为空');
  console.log(`     （ability: polarity=${ab.polarity}, consistency=${ab.consistency.toFixed(2)} ✓）`);
});

check('single 来源被标为 single', () => {
  const singles = persona.clusters.filter((c) => c.confidence === 'single');
  if (singles.length === 0) throw new Error('没有 single 聚类');
});

check('samples 带原文证据', () => {
  const p = persona.clusters.find((c) => c.dimension === 'personality');
  if (!p.samples || p.samples.length === 0) throw new Error('没有 samples');
  if (!p.samples[0].evidence) throw new Error('sample 缺 evidence');
  console.log(`     （证据示例：${JSON.stringify(p.samples[0].evidence)}）`);
});

check('报告渲染包含来源人数与证据', () => {
  const md = s.renderReport(persona);
  if (!md || md.length < 100) throw new Error('报告太短');
  if (!md.includes('来源人数')) throw new Error('报告缺少「来源人数」');
  if (!md.includes('较真')) throw new Error('报告缺少证据原文');
  console.log(`     （报告 ${md.length} 字符）`);
});

check('空库不崩', () => {
  const empty = new ImpressionStore({ dbPath: ':memory:', now: () => NOW });
  const p = empty.buildPersona();
  if (!p) throw new Error('buildPersona 返回空');
  empty.renderReport(p);
  empty.stats();
  empty.close();
});

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
s.close();
process.exit(fail === 0 ? 0 : 1);
