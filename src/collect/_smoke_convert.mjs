// 验证 convert.js：JSONL 记录 → extract 管线的 Message[]
import { recordsToMessages } from './convert.js';

let pass = 0, fail = 0;
const check = (n, fn) => { try { fn(); console.log(`  ✅ ${n}`); pass++; } catch (e) { console.log(`  ❌ ${n}: ${e.message}`); fail++; } };

const records = [
  { ts: Date.UTC(2026, 8, 25, 12, 0, 0), peer: 'group:971947530', peerName: '测试群',
    senderId: '2', senderName: '张三', self: false, text: '你这人就是太较真了，一点小事都要抠到底', messageId: 1 },
  { ts: Date.UTC(2026, 8, 25, 12, 1, 0), peer: 'group:971947530', peerName: '测试群',
    senderId: '1540754935', senderName: '大肥鱼', self: true, text: '哈哈被你说中了', messageId: 2 },
  { ts: Date.UTC(2026, 8, 25, 12, 5, 0), peer: 'group:971947530', peerName: '测试群',
    senderId: '3', senderName: '李四', self: false, text: '你最近怎么老是熬夜啊', messageId: 3 },
  { ts: Date.UTC(2026, 8, 25, 13, 0, 0), peer: 'private:2192326480', peerName: '凌蘭',
    senderId: '2192326480', senderName: '凌蘭', self: false, text: '他人挺靠谱的', messageId: 4 },
];

console.log('=== convert.js ===\n');

let out;
check('① 按 peer 过滤', () => {
  out = recordsToMessages(records, { peer: 'group:971947530', selfName: '大肥鱼' });
  if (!Array.isArray(out)) throw new Error('返回不是数组');
  if (out.length !== 1) throw new Error(`应返回 1 组，得到 ${out.length}`);
  if (out[0].messages.length !== 3) throw new Error(`应有 3 条消息，得到 ${out[0].messages.length}`);
});

check('② Message 结构齐全', () => {
  for (const m of out[0].messages) {
    for (const k of ['index', 'speaker', 'role', 'time', 'text', 'raw']) {
      if (!(k in m)) throw new Error(`缺字段 ${k}`);
    }
  }
});

check('③ ★ self 记录 role=self，其它 role=other', () => {
  const self = out[0].messages.filter((m) => m.role === 'self');
  const other = out[0].messages.filter((m) => m.role === 'other');
  if (self.length !== 1) throw new Error(`self 应为 1 条，得到 ${self.length}`);
  if (other.length !== 2) throw new Error(`other 应为 2 条，得到 ${other.length}`);
});

check('④ ★ raw 里必须包含 text（evidence 溯源底本）', () => {
  for (const m of out[0].messages) {
    if (!m.raw.includes(m.text)) {
      throw new Error(`raw 未包含 text\n  raw=${JSON.stringify(m.raw)}\n  text=${JSON.stringify(m.text)}`);
    }
  }
});

check('⑤ 按 ts 升序', () => {
  const idx = out[0].messages.map((m) => m.index);
  for (let i = 1; i < idx.length; i++) if (idx[i] <= idx[i - 1]) throw new Error('index 未升序');
  const t = out[0].messages.map((m) => m.time);
  if (t[0] > t[1]) throw new Error('time 未升序');
});

check('⑥ context 正确（group → group）', () => {
  if (out[0].context !== 'group') throw new Error(`得到 ${out[0].context}`);
});

check('⑦ context 正确（private → private_chat）', () => {
  const p = recordsToMessages(records, { peer: 'private:2192326480', selfName: '大肥鱼' });
  if (p[0].context !== 'private_chat') throw new Error(`得到 ${p[0].context}`);
});

check('⑧ sourcePeer 正确', () => {
  if (out[0].sourcePeer !== 'group:971947530') throw new Error(`得到 ${out[0].sourcePeer}`);
});

check('⑨ time 格式为 YYYY-MM-DD HH:MM:SS', () => {
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(out[0].messages[0].time)) {
    throw new Error(`格式不对: ${out[0].messages[0].time}`);
  }
});

check('⑩ 空记录不崩', () => {
  const r = recordsToMessages([], { peer: 'group:1', selfName: 'x' });
  if (!Array.isArray(r)) throw new Error('应返回数组');
});

check('⑪ 无匹配 peer 返回空数组', () => {
  const r = recordsToMessages(records, { peer: 'group:999999', selfName: 'x' });
  if (r.length !== 0) throw new Error(`应返回空，得到 ${r.length}`);
});

console.log('\n=== 样例输出（第 1 组）===');
for (const m of out[0].messages) {
  console.log(`  [${m.index}] ${m.role.padEnd(5)} ${String(m.speaker).padEnd(6)} ${m.time}  ${m.text.slice(0, 30)}`);
}
console.log(`  raw 示例: ${JSON.stringify(out[0].messages[0].raw)}`);

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
