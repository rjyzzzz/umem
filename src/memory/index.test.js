// index.test.js
// 印象记忆库回归测试。
// 覆盖红线用例与常规用例，全部基于 node:test + node:assert，零第三方依赖。

import { test } from 'node:test';
import assert from 'node:assert';
import { ImpressionStore } from './index.js';
import { tokenize, hasCJK } from './tokenize.js';

test('2字中文词召回：「考研」命中含「他在准备考研」的条目', () => {
  const store = new ImpressionStore({ dbPath: ':memory:' });
  store.addParticipant({ peerId: 'peer:A', display: 'A' });

  const rawText = '他在准备考研，复习了很久';
  const { id } = store.addImpression({
    sourcePeer: 'peer:A',
    statement: '他在准备考研',
    dimension: 'ability',
    polarity: 'neutral',
    evidence: '他在准备考研',
    context: 'private_chat',
    spontaneity: 'spontaneous',
    saidAt: 1700000000000,
  }, rawText);

  const results = store.search('考研');
  assert.equal(results.length, 1);
  assert.equal(results[0].id, id);
  assert.ok(results[0].statement.includes('考研'));

  store.close();
});

test('evidence 溯源校验：非原文子串必须抛错', () => {
  const store = new ImpressionStore({ dbPath: ':memory:' });
  store.addParticipant({ peerId: 'peer:A' });

  assert.throws(() => {
    store.addImpression({
      sourcePeer: 'peer:A',
      statement: '他说我做事较真',
      dimension: 'personality',
      polarity: 'positive',
      evidence: '这段文字不在 rawText 里',
      context: 'private_chat',
    }, '原始聊天记录原文');
  }, /verbatim substring of rawText/);

  store.close();
});

test('可控时钟：注入的 now() 决定 createdAt，saidAt 由输入决定', () => {
  const nowValue = 1700000000123;
  const store = new ImpressionStore({ dbPath: ':memory:', now: () => nowValue });
  store.addParticipant({ peerId: 'peer:A' });

  const saidAt = nowValue - 1000;
  store.addImpression({
    sourcePeer: 'peer:A',
    statement: '他觉得我很准时',
    dimension: 'personality',
    polarity: 'positive',
    evidence: '他觉得我很准时',
    context: 'private_chat',
    saidAt,
  }, '他觉得我很准时');

  const rows = store.byPeer('peer:A');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].saidAt, saidAt);
  assert.equal(rows[0].createdAt, nowValue);

  store.close();
});

test('未同意来源：addImpression 前未 addParticipant 必须抛错', () => {
  const store = new ImpressionStore({ dbPath: ':memory:' });

  assert.throws(() => {
    store.addImpression({
      sourcePeer: 'peer:X',
      statement: '任意评价',
      dimension: 'personality',
      polarity: 'positive',
      evidence: '任意评价',
      context: 'private_chat',
    }, '任意评价');
  }, /is not registered/);

  store.close();
});

test('撤回删除：withdrawParticipant 后该来源数据从索引和表中消失', () => {
  const store = new ImpressionStore({ dbPath: ':memory:' });
  store.addParticipant({ peerId: 'peer:A' });

  store.addImpression({
    sourcePeer: 'peer:A',
    statement: '他在准备考研',
    dimension: 'ability',
    polarity: 'neutral',
    evidence: '他在准备考研',
    context: 'private_chat',
  }, '他在准备考研');

  assert.equal(store.byPeer('peer:A').length, 1);
  assert.equal(store.search('考研').length, 1);

  const { removed } = store.withdrawParticipant('peer:A');
  assert.equal(removed, 1);
  assert.equal(store.byPeer('peer:A').length, 0);
  assert.equal(store.search('考研').length, 0);

  store.close();
});

test('tokenize 幂等 + 中文/英文/数字混合', () => {
  const cjk = tokenize('他在准备考研');
  assert.ok(cjk.includes('准备'));
  assert.ok(cjk.includes('考研'));
  assert.equal(cjk, tokenize('他在准备考研'));

  const mixed = tokenize('RTX 5070 显卡');
  assert.ok(mixed.includes('rtx'));
  assert.ok(mixed.includes('5070'));
  assert.ok(mixed.includes('显卡'));
  assert.equal(mixed, tokenize('RTX 5070 显卡'));

  assert.equal(tokenize(''), '');
  assert.equal(tokenize('，。！'), '');

  assert.ok(hasCJK('考研'));
  assert.ok(!hasCJK('hello'));
});

test('聚类：3 人同向 → confidence=high；1 人 → single', () => {
  const store = new ImpressionStore({ dbPath: ':memory:' });
  ['peer:A', 'peer:B', 'peer:C', 'peer:D'].forEach(p =>
    store.addParticipant({ peerId: p })
  );

  const common = {
    dimension: 'personality',
    polarity: 'positive',
    evidence: '做事认真',
    context: 'private_chat',
  };

  store.addImpression({ sourcePeer: 'peer:A', statement: 'A 认为做事认真', ...common }, '做事认真');
  store.addImpression({ sourcePeer: 'peer:B', statement: 'B 认为做事认真', ...common }, '做事认真');
  store.addImpression({ sourcePeer: 'peer:C', statement: 'C 认为做事认真', ...common }, '做事认真');

  // 单独一条、另一维度，应形成 single 簇
  store.addImpression({
    sourcePeer: 'peer:D',
    statement: 'D 认为学习能力强',
    dimension: 'ability',
    polarity: 'positive',
    evidence: '学习能力强',
    context: 'private_chat',
  }, '学习能力强');

  const persona = store.buildPersona();

  const high = persona.clusters.find(c => c.dimension === 'personality');
  assert.ok(high);
  assert.equal(high.peerCount, 3);
  assert.equal(high.confidence, 'high');
  assert.equal(high.consistency, 1);

  const single = persona.clusters.find(c => c.dimension === 'ability');
  assert.ok(single);
  assert.equal(single.peerCount, 1);
  assert.equal(single.confidence, 'single');

  store.close();
});

test('加权正确性：A 说 5 次 vs B 说 1 次，peerCount 为 2 而非 6', () => {
  const store = new ImpressionStore({ dbPath: ':memory:' });
  store.addParticipant({ peerId: 'peer:A' });
  store.addParticipant({ peerId: 'peer:B' });

  const common = {
    dimension: 'ability',
    polarity: 'positive',
    evidence: '能力强',
    context: 'private_chat',
  };

  for (let i = 0; i < 5; i += 1) {
    store.addImpression({ sourcePeer: 'peer:A', statement: `A${i} 评价`, ...common }, '能力强');
  }
  store.addImpression({ sourcePeer: 'peer:B', statement: 'B 评价', ...common }, '能力强');

  const persona = store.buildPersona();
  const cluster = persona.clusters.find(c => c.dimension === 'ability');
  assert.ok(cluster);
  assert.equal(cluster.peerCount, 2);
  assert.equal(cluster.memberCount, 6);
  assert.equal(cluster.confidence, 'medium');

  store.close();
});

test('极性冲突：2 人说好 1 人说坏 → 进 divergent', () => {
  const store = new ImpressionStore({ dbPath: ':memory:' });
  ['peer:A', 'peer:B', 'peer:C'].forEach(p =>
    store.addParticipant({ peerId: p })
  );

  const common = {
    dimension: 'emotion',
    evidence: '情绪',
    context: 'private_chat',
  };

  store.addImpression({ sourcePeer: 'peer:A', statement: 'A 认为情绪稳定', polarity: 'positive', ...common }, '情绪');
  store.addImpression({ sourcePeer: 'peer:B', statement: 'B 认为情绪稳定', polarity: 'positive', ...common }, '情绪');
  store.addImpression({ sourcePeer: 'peer:C', statement: 'C 认为情绪波动', polarity: 'negative', ...common }, '情绪');

  const persona = store.buildPersona();
  const cluster = persona.clusters.find(c => c.dimension === 'emotion');
  assert.ok(cluster);
  assert.equal(cluster.peerCount, 3);
  assert.ok(cluster.consistency < 1);

  assert.equal(persona.divergent.length, 1);
  assert.equal(persona.divergent[0].dimension, 'emotion');

  store.close();
});

test('报告渲染：包含每个聚类的来源人数与证据原文', () => {
  const store = new ImpressionStore({ dbPath: ':memory:' });
  store.addParticipant({ peerId: 'peer:A' });
  store.addParticipant({ peerId: 'peer:B' });

  const common = {
    dimension: 'personality',
    polarity: 'positive',
    evidence: '做事认真',
    context: 'private_chat',
  };
  store.addImpression({ sourcePeer: 'peer:A', statement: 'A 说做事认真', ...common }, '做事认真');
  store.addImpression({ sourcePeer: 'peer:B', statement: 'B 说做事认真', ...common }, '做事认真');

  const persona = store.buildPersona();
  const report = store.renderReport(persona);
  assert.equal(typeof report, 'string');
  assert.ok(report.length > 0);
  assert.ok(report.includes('做事认真'));

  const cluster = persona.clusters.find(c => c.dimension === 'personality');
  assert.ok(report.includes(String(cluster.peerCount)));

  store.close();
});

test('stats 统计正确', () => {
  const store = new ImpressionStore({ dbPath: ':memory:' });
  store.addParticipant({ peerId: 'peer:A' });
  store.addParticipant({ peerId: 'peer:B' });

  store.addImpression({
    sourcePeer: 'peer:A',
    statement: '性格外向',
    dimension: 'personality',
    polarity: 'positive',
    evidence: '性格外向',
    context: 'private_chat',
  }, '性格外向');

  store.addImpression({
    sourcePeer: 'peer:B',
    statement: '学习能力不错',
    dimension: 'ability',
    polarity: 'neutral',
    evidence: '学习能力不错',
    context: 'group',
  }, '学习能力不错');

  const s = store.stats();
  assert.equal(s.total, 2);
  assert.equal(s.active, 2);
  assert.equal(s.peers, 2);
  assert.equal(s.byDimension.personality, 1);
  assert.equal(s.byDimension.ability, 1);
  assert.equal(s.byPolarity.positive, 1);
  assert.equal(s.byPolarity.neutral, 1);
  assert.equal(s.byContext.private_chat, 1);
  assert.equal(s.byContext.group, 1);

  store.close();
});

test('空库不崩', () => {
  const store = new ImpressionStore({ dbPath: ':memory:' });

  assert.deepEqual(store.search('任意词'), []);
  assert.deepEqual(store.byPeer('peer:X'), []);

  const s = store.stats();
  assert.equal(s.total, 0);
  assert.equal(s.active, 0);
  assert.equal(s.peers, 0);

  const persona = store.buildPersona();
  assert.equal(persona.impressionCount, 0);
  assert.equal(persona.peerCount, 0);
  assert.equal(persona.clusters.length, 0);
  assert.equal(persona.consensus.length, 0);
  assert.equal(persona.divergent.length, 0);
  assert.equal(persona.singles.length, 0);

  const report = store.renderReport(persona);
  assert.equal(typeof report, 'string');

  store.close();
});
