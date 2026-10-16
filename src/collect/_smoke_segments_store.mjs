// 验证 segments.js（OneBot 段解析）与 store-log.js（JSONL 读写）
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync, existsSync, appendFileSync } from 'node:fs';
import { segmentsToText } from './segments.js';
import { appendMessage, readMessages, pruneByAge } from './store-log.js';

let pass = 0, fail = 0;
const check = (n, fn) => { try { fn(); console.log(`  ✅ ${n}`); pass++; } catch (e) { console.log(`  ❌ ${n}: ${e.message}`); fail++; } };

console.log('=== segments.js ===\n');

check('① text 段', () => {
  const r = segmentsToText([{ type: 'text', data: { text: '你好' } }]);
  if (r !== '你好') throw new Error(`得到 ${JSON.stringify(r)}`);
});

check('② at 段（普通 + all）', () => {
  const a = segmentsToText([{ type: 'at', data: { qq: '12345' } }]);
  const b = segmentsToText([{ type: 'at', data: { qq: 'all' } }]);
  if (!a.includes('12345')) throw new Error('at 丢失 qq');
  if (!b.includes('全体')) throw new Error('at all 不对: ' + b);
});

check('③ 全部段类型都被覆盖（不丢内容）', () => {
  const types = ['text', 'at', 'image', 'face', 'emoji', 'record', 'video', 'file', 'reply', 'json', 'xml'];
  for (const t of types) {
    const r = segmentsToText([{ type: t, data: { text: 'x', qq: '1' } }]);
    if (typeof r !== 'string' || r === '') throw new Error(`类型 ${t} 产出为空`);
  }
});

check('④ 未知段类型有占位符', () => {
  const r = segmentsToText([{ type: 'something_new', data: {} }]);
  if (!r.includes('[')) throw new Error('未知类型没有占位符: ' + r);
});

check('⑤ 混合段拼接', () => {
  const r = segmentsToText([
    { type: 'at', data: { qq: '999' } },
    { type: 'text', data: { text: '你最近怎么老是熬夜啊' } },
    { type: 'image', data: {} },
  ]);
  if (!r.includes('熬夜')) throw new Error('正文丢失');
  if (!r.includes('图片')) throw new Error('图片占位丢失');
});

check('⑥ CQ 字符串形式', () => {
  const r = segmentsToText('[CQ:at,qq=888] 你好 [CQ:image,file=x.jpg]');
  if (!r.includes('888')) throw new Error('CQ at 没解析');
  if (!r.includes('图片')) throw new Error('CQ image 没解析');
});

check('⑦ 空输入', () => {
  for (const v of [[], '', null, undefined]) {
    const r = segmentsToText(v);
    if (r !== '') throw new Error(`输入 ${JSON.stringify(v)} 应为空串，得到 ${JSON.stringify(r)}`);
  }
});

console.log('\n=== store-log.js ===\n');

const f = join(tmpdir(), `collect-smoke-${Date.now()}.jsonl`);

try {
  check('⑧ append + read 往返（中文/emoji/换行都不丢）', () => {
    const recs = [
      { ts: 1000, peer: 'group:1', peerName: '测试群', senderId: '2', senderName: '张三', self: false, text: '你这人太较真了\n换行测试 🐳', messageId: 1 },
      { ts: 2000, peer: 'group:1', peerName: '测试群', senderId: '1540754935', senderName: '大肥鱼', self: true, text: '哈哈', messageId: 2 },
    ];
    for (const r of recs) appendMessage(f, r);
    const { records, badLines } = readMessages(f);
    if (records.length !== 2) throw new Error(`读到 ${records.length} 条`);
    if (badLines !== 0) throw new Error(`坏行 ${badLines}`);
    if (!records[0].text.includes('换行测试')) throw new Error('正文丢失');
    if (!records[0].text.includes('🐳')) throw new Error('emoji 丢失');
  });

  check('⑨ 坏行跳过并计数，不抛错', () => {
    appendMessage(f, { ts: 3000, peer: 'group:1', peerName: 'x', senderId: '3', senderName: 'y', self: false, text: 'ok', messageId: 3 });
    // 手工塞一行坏数据
    appendFileSync(f, 'this is not json\n', 'utf8');
    const { records, badLines } = readMessages(f);
    if (records.length !== 3) throw new Error(`应读到 3 条，得到 ${records.length}`);
    if (badLines < 1) throw new Error('坏行没被计数');
  });

  check('⑩ pruneByAge 按时间清理', () => {
    // ★ now 必须远大于 ts，否则 cutoff = now - retention 会变成负数、什么都清不掉
    const now = 1000 * 86400000;   // 「现在」是 1000 天后
    const r = pruneByAge(f, 1, now);   // 保留 1 天 ⇒ 仅保留 ts >= now-1天 的记录
    const { records } = readMessages(f);
    if (records.length !== 0) throw new Error(`应清空，还有 ${records.length} 条`);
    console.log(`     removed=${r.removed} kept=${r.kept}`);
  });

  check('⑪ pruneByAge retention<=0 不清理', () => {
    appendMessage(f, { ts: 5, peer: 'g:1', peerName: 'x', senderId: '1', senderName: 'a', self: false, text: 'keep', messageId: 9 });
    const before = readMessages(f).records.length;
    pruneByAge(f, 0, Date.now());
    const after = readMessages(f).records.length;
    if (after !== before) throw new Error('retention=0 不该清理');
  });

  check('⑫ 空文件不崩', () => {
    const empty = join(tmpdir(), `collect-empty-${Date.now()}.jsonl`);
    const { records, badLines } = readMessages(empty);
    if (records.length !== 0 || badLines !== 0) throw new Error('空文件应返回空');
  });
} finally {
  if (existsSync(f)) rmSync(f, { force: true });
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
