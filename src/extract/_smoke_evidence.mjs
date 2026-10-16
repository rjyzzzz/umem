// 验证 evidence.js 的四条红线（这是防 LLM 编造引文的核心）
import { verifyEvidence } from './evidence.js';

let pass = 0, fail = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ✅ ${name}`); pass++; }
  catch (e) { console.log(`  ❌ ${name}: ${e.message}`); fail++; }
};

const RAW = '你这人就是太较真了，一点小事都要抠到底，不过说实话交给你的活我最放心';
const RAW_MULTILINE = '张三：你这人就是太较真了\n一点小事都要抠到底';

console.log('=== evidence.js 红线验证 ===\n');

check('① 精确匹配 → ok, repaired=false', () => {
  const r = verifyEvidence('你这人就是太较真了', RAW);
  if (!r.ok) throw new Error('竟然失败: ' + r.reason);
  if (r.repaired) throw new Error('不该标为 repaired');
});

check('② 只差空白/换行 → 修复成功，且返回真实切片', () => {
  // LLM 把换行改成了空格
  const r = verifyEvidence('你这人就是太较真了 一点小事都要抠到底', RAW_MULTILINE);
  if (!r.ok) throw new Error('修复失败: ' + r.reason);
  if (!r.repaired) throw new Error('应标记 repaired');
  if (!RAW_MULTILINE.includes(r.evidence)) throw new Error(`★ 返回值不是原文切片: ${JSON.stringify(r.evidence)}`);
  console.log(`     修复为: ${JSON.stringify(r.evidence)}`);
});

check('③ 被改写几个字 → 模糊匹配修复，且返回真实切片', () => {
  // 原文是「太较真」，这里故意写成「太认真了」（差 2 字）
  const r = verifyEvidence('你这人就是太认真了，一点小事都要抠到底', RAW);
  if (!r.ok) throw new Error(`模糊匹配失败: ${r.reason} bestScore=${r.bestScore}`);
  if (!RAW.includes(r.evidence)) throw new Error(`★ 返回值不是原文切片: ${JSON.stringify(r.evidence)}`);
  console.log(`     修复为: ${JSON.stringify(r.evidence)}`);
});

check('④ 完全不存在 → ok=false 且原因明确', () => {
  const r = verifyEvidence('今天天气真不错适合出去散步', RAW);
  if (r.ok) throw new Error('不该成功');
  if (r.reason !== 'no-match') throw new Error('原因不对: ' + r.reason);
  console.log(`     reason=${r.reason} bestScore=${r.bestScore}`);
});

check('⑤ 过短（<4 字符）→ too-short', () => {
  const r = verifyEvidence('较真', RAW);
  if (r.ok) throw new Error('不该成功');
  if (r.reason !== 'too-short') throw new Error('原因不对: ' + r.reason);
});

check('⑥ 空/非字符串 → empty', () => {
  for (const v of ['', null, undefined, 123]) {
    const r = verifyEvidence(v, RAW);
    if (r.ok) throw new Error(`不该成功: ${v}`);
  }
});

check('⑦ ★ 暴力验证：修复后的返回值必须总能在原文里找到', () => {
  const cases = [
    ['你这人就是太较真了', RAW],
    ['太较真了 一点小事', RAW],
    ['你这人就是太认真了，一点小事都要抠到底', RAW],
    ['你这人就是太较真', RAW],
    ['一点小事都要抠到底', RAW],
  ];
  for (const [ev, raw] of cases) {
    const r = verifyEvidence(ev, raw);
    if (!r.ok) continue;   // 拒了也算合法结果
    if (!raw.includes(r.evidence)) {
      throw new Error(`★ 违规！evidence=${JSON.stringify(r.evidence)} 不在原文中`);
    }
  }
});

check('⑧ 去引号边缘', () => {
  const r = verifyEvidence('「你这人就是太较真了」', RAW);
  if (!r.ok) throw new Error('去引号后应能匹配: ' + r.reason);
  if (!RAW.includes(r.evidence)) throw new Error('返回值不是切片');
});

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
