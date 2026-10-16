// 快速自测 store.js（不依赖 index.js / 测试框架）
import { Store } from './store.js';

let pass = 0, fail = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ✅ ${name}`); pass++; }
  catch (e) { console.log(`  ❌ ${name}: ${e.message}`); fail++; }
};

const fixedNow = 1700000000000;
const store = new Store({ dbPath: ':memory:', now: () => fixedNow });

console.log('=== store.js 自测 ===');

check('建库成功', () => {
  if (!store.db) throw new Error('no db');
});

check('登记参与者', () => {
  store.addParticipant({ peerId: 'peer:A', display: '好友A', consentNote: '口头告知' });
  const p = store.db.prepare('SELECT * FROM participant WHERE peer_id = ?').get('peer:A');
  if (!p) throw new Error('未写入');
  if (p.consented_at !== fixedNow) throw new Error('consented_at 不对: ' + p.consented_at);
});

check('未登记来源被拒', () => {
  try {
    store.addImpression({
      sourcePeer: 'peer:Z', statement: '他很好', dimension: 'personality',
      polarity: 'positive', evidence: '他很好', context: 'private_chat',
    }, '他很好');
    throw new Error('竟然没抛错');
  } catch (e) {
    if (/not registered/i.test(e.message)) return;
    throw new Error('抛了但原因不对: ' + e.message);
  }
});

check('evidence 必须是原文子串', () => {
  try {
    store.addImpression({
      sourcePeer: 'peer:A', statement: '他觉得我较真', dimension: 'personality',
      polarity: 'neutral', evidence: '你这人就是太较真了', context: 'private_chat',
    }, '完全不同的原文');
    throw new Error('竟然没抛错');
  } catch (e) {
    if (/verbatim substring/i.test(e.message)) return;
    throw new Error('抛了但原因不对: ' + e.message);
  }
});

let id1;
check('写入印象（含中文 rawText）', () => {
  const raw = '你这人就是太较真了，什么事都要抠到底';
  const r = store.addImpression({
    sourcePeer: 'peer:A', statement: '他觉得我做事很较真', dimension: 'personality',
    polarity: 'neutral', evidence: '你这人就是太较真了', context: 'private_chat',
    spontaneity: 'spontaneous',
  }, raw);
  id1 = r.id;
  if (!id1) throw new Error('没有返回 id');
});

check('★ 2 字中文词召回（考研）', () => {
  const raw = '我看你最近一直在准备考研吧';
  store.addImpression({
    sourcePeer: 'peer:A', statement: '他知道我在准备考研', dimension: 'ability',
    polarity: 'neutral', evidence: '准备考研', context: 'private_chat',
  }, raw);
  const hits = store.search('考研');
  if (hits.length === 0) throw new Error('❌ 考研 检索不到（FTS5 trigram 那个坑复发了）');
});

check('byPeer 返回', () => {
  const list = store.byPeer('peer:A');
  if (list.length < 2) throw new Error(`只返回 ${list.length} 条`);
});

check('stats 统计', () => {
  const s = store.stats();
  if (s.total < 2) throw new Error('total 不对: ' + s.total);
  if (s.peers < 1) throw new Error('peers 不对: ' + s.peers);
});

check('撤回真删除', () => {
  store.addParticipant({ peerId: 'peer:B', display: '好友B' });
  store.addImpression({
    sourcePeer: 'peer:B', statement: '他说我懒', dimension: 'habit',
    polarity: 'negative', evidence: '你也太懒了吧', context: 'private_chat',
  }, '你也太懒了吧');
  if (store.byPeer('peer:B').length === 0) throw new Error('B 没写进去');
  const r = store.withdrawParticipant('peer:B');
  if (r.removed === 0) throw new Error('removed=0');
  if (store.byPeer('peer:B').length !== 0) throw new Error('撤回后仍有数据');
});

check('撤回后 search 检不到', () => {
  const hits = store.search('懒');
  if (hits.length !== 0) throw new Error(`撤回后还能搜到 ${hits.length} 条`);
});

check('快照', () => {
  const r = store.snapshot({ generatedAt: fixedNow, peerCount: 1, impressionCount: 2 }, '/tmp/x.md');
  if (!r.id) throw new Error('快照没返回 id');
});

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
store.close();
process.exit(fail === 0 ? 0 : 1);
