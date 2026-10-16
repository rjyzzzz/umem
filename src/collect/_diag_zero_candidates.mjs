// 诊断：为什么候选窗口是 0
import { readMessages } from './store-log.js';
import { recordsToMessages } from './convert.js';
import { selectCandidates } from '../extract/filter.js';

const LOG = 'D:/dsh/微信桥接/state/qq-messages.jsonl';
const { records } = readMessages(LOG);

console.log('=== 采集到的原始记录 ===');
for (const r of records) {
  console.log(`  peer=${r.peer}`);
  console.log(`    发送者=${r.self ? '(自己)' : r.senderName}  时间=${new Date(r.ts).toLocaleString()}`);
  console.log(`    正文=${JSON.stringify(r.text)}`);
  console.log('');
}

// 按会话分组做 convert + filter
const byPeer = new Map();
for (const r of records) {
  if (!byPeer.has(r.peer)) byPeer.set(r.peer, []);
  byPeer.get(r.peer).push(r);
}

for (const [peer, recs] of byPeer) {
  console.log(`=== 会话 ${peer} ===`);
  const groups = recordsToMessages(recs, { peer, selfName: '大肥鱼' });
  if (groups.length === 0) { console.log('  convert 返回空\n'); continue; }
  const { messages } = groups[0];
  console.log(`  convert 出 ${messages.length} 条 Message：`);
  for (const m of messages) {
    console.log(`    [${m.index}] role=${m.role} speaker=${m.speaker}`);
    console.log(`        text=${JSON.stringify(m.text)}`);
  }

  const cands = selectCandidates(messages, { selfNames: ['大肥鱼'] });
  console.log(`  → 候选窗口 ${cands.length} 个`);
  for (const c of cands) console.log(`      reason=${c.reason}  消息数=${c.messages.length}`);
  console.log('');
}

// 逐个规则排查（用 group 那条做例子）
const gPeer = 'group:580750290';
if (byPeer.has(gPeer)) {
  const { messages } = recordsToMessages(byPeer.get(gPeer), { peer: gPeer, selfName: '大肥鱼' })[0];
  console.log('=== 规则命中排查（group:580750290）===');
  const selfNames = ['大肥鱼'];
  const speakers = new Set(messages.filter((m) => m.speaker).map((m) => m.speaker));
  const hasSelf = messages.some((m) => m.role === 'self');
  console.log(`  说话人 ${speakers.size} 个: ${[...speakers].join('、')}   含self=${hasSelf}`);
  console.log(`  ⇒ 1v1 规则：${speakers.size === 2 && hasSelf ? '命中' : '不命中（群聊，说话人≠2）'}`);

  for (const m of messages) {
    if (m.role !== 'other') continue;
    const t = m.text;
    const mentions = selfNames.some((n) => t.toLowerCase().includes(n.toLowerCase()));
    // 与 filter.js 同源的线索词（这里只做展示）
    const clue = /你(这个人|总是|太|也|从来|怎么|就是)|他(这人|这个人|总是|太)|她(这人|这个人)|靠谱|较真|认真|拖沓|熬夜/.test(t);
    console.log(`  "${t.slice(0, 24)}"  → 提到我=${mentions}  含评价线索=${clue}`);
  }
}
