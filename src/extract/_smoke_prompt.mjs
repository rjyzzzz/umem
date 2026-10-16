// 验证 prompt.js 的 JSON 解析健壮性（LLM 输出不可控，这是重点）
import { parseLlmJson, buildSystemPrompt, buildExtractionPrompt } from './prompt.js';

let pass = 0, fail = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ✅ ${name}`); pass++; }
  catch (e) { console.log(`  ❌ ${name}: ${e.message}`); fail++; }
};

console.log('=== prompt.js JSON 解析健壮性 ===\n');

const GOOD = '{"impressions":[{"statement":"他觉得我较真","dimension":"personality","polarity":"neutral","evidence":"太较真了","confidence":0.9}]}';

check('① 纯净 JSON', () => {
  const o = parseLlmJson(GOOD);
  if (o.impressions.length !== 1) throw new Error('条数不对');
});

check('② 被 ```json 围栏包裹', () => {
  const o = parseLlmJson('```json\n' + GOOD + '\n```');
  if (o.impressions.length !== 1) throw new Error('解析失败');
});

check('③ 被无语言标记的 ``` 包裹', () => {
  const o = parseLlmJson('```\n' + GOOD + '\n```');
  if (o.impressions.length !== 1) throw new Error('解析失败');
});

check('④ 前后有解释性文字', () => {
  const o = parseLlmJson('好的，我分析如下：\n' + GOOD + '\n以上就是结果。');
  if (o.impressions.length !== 1) throw new Error('解析失败');
});

check('⑤ 尾随逗号', () => {
  const o = parseLlmJson('{"impressions":[{"statement":"x","evidence":"y",}],}');
  if (!o.impressions) throw new Error('解析失败');
});

check('⑥ 空结果数组', () => {
  const o = parseLlmJson('{"impressions":[]}');
  if (o.impressions.length !== 0) throw new Error('应为空数组');
});

check('⑦ 非法 JSON → 抛错且带原文片段', () => {
  try {
    parseLlmJson('这不是 JSON，完全是废话');
    throw new Error('应该抛错');
  } catch (e) {
    if (/不是 JSON|废话|Unexpected|JSON/i.test(e.message)) return;
    throw new Error('抛了但消息里没带原始文本: ' + e.message.slice(0, 80));
  }
});

check('⑧ system prompt 含关键约束', () => {
  const s = buildSystemPrompt();
  for (const kw of ['JSON', 'evidence', '逐字', 'dimension']) {
    if (!s.includes(kw)) throw new Error(`system prompt 缺少关键约束: ${kw}`);
  }
});

check('⑨ 抽取 prompt 含目标名与原文', () => {
  // 注意：函数用的是 Message.raw（含发言人+时间），不是 text
  const win = {
    messages: [{ role: 'other', speaker: '张三', text: '你这人太较真了', raw: '张三 12:00:00\n你这人太较真了' }],
    reason: 'test',
  };
  const p = buildExtractionPrompt(win, { targetName: '大肥鱼' });
  if (!p.includes('大肥鱼')) throw new Error('缺少目标名');
  if (!p.includes('太较真')) throw new Error('缺少原文');
  if (!p.includes('张三')) throw new Error('缺少发言人');
});

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
