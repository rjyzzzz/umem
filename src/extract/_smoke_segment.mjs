// 验证 segment.js 在真实聊天格式上的解析
import { segment } from './segment.js';
import { readFileSync } from 'node:fs';

const txt = readFileSync(new URL('./fixtures/sample-chat.txt', import.meta.url), 'utf8');
const msgs = segment(txt, { selfNames: ['我', '大肥鱼'] });

console.log('=== 解析结果 ===');
console.log(`共 ${msgs.length} 条\n`);
for (const m of msgs) {
  const t = m.text.length > 36 ? m.text.slice(0, 36) + '…' : m.text;
  const sp = String(m.speaker ?? '(无)').padEnd(10);
  const tm = String(m.time ?? '-').padEnd(20);
  console.log(`  [${String(m.index).padStart(2)}] ${(m.role || '?').padEnd(7)} ${sp} ${tm} ${t.replace(/\n/g, '⏎')}`);
}

console.log('\n=== 角色统计 ===');
const byRole = {};
for (const m of msgs) byRole[m.role] = (byRole[m.role] || 0) + 1;
console.log('  ' + JSON.stringify(byRole));

console.log('\n=== 关键断言 ===');
let pass = 0, fail = 0;
const check = (n, fn) => { try { fn(); console.log(`  ✅ ${n}`); pass++; } catch (e) { console.log(`  ❌ ${n}: ${e.message}`); fail++; } };

check('非空解析出消息', () => { if (msgs.length === 0) throw new Error('0 条'); });
check('识别出 self 角色（我/大肥鱼）', () => {
  const self = msgs.filter((m) => m.role === 'self');
  if (self.length === 0) throw new Error('没有 self');
  console.log(`     self 条数=${self.length}`);
});
check('识别出 other 角色', () => {
  const other = msgs.filter((m) => m.role === 'other');
  if (other.length === 0) throw new Error('没有 other');
  console.log(`     other 条数=${other.length}，发言人=${[...new Set(msgs.filter(m=>m.role==='other').map(m=>m.speaker))].join('、')}`);
});
check('多行正文未被截断', () => {
  const long = msgs.find((m) => m.text.includes('交给你的活我最放心'));
  if (!long) throw new Error('多行正文被截断了');
});
check('识别出时间戳', () => {
  const withTime = msgs.filter((m) => m.time);
  if (withTime.length === 0) throw new Error('没有识别出时间');
  console.log(`     有时间戳 ${withTime.length}/${msgs.length} 条，示例=${JSON.stringify(withTime[0]?.time)}`);
});
check('发言人名字正确（不含时间戳）', () => {
  const bad = msgs.find((m) => m.speaker && /\d{4}-\d{2}-\d{2}|\d{2}:\d{2}/.test(m.speaker));
  if (bad) throw new Error(`发言人里混入了时间: ${JSON.stringify(bad.speaker)}`);
});
check('空输入不崩', () => {
  if (segment('', { selfNames: [] }).length !== 0) throw new Error('空输入应返回 []');
  if (segment('   \n  ', { selfNames: [] }).length !== 0) throw new Error('纯空白应返回 []');
});

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
