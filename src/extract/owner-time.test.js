// owner-time.test.js
// 第二批修复的专项回归：evidence 归属（重复片段 / 跨消息 / 不可信 messageIndex）
// 与 saidAt 时区往返。直接 `node src/extract/owner-time.test.js` 运行。
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { extractImpressions, resolveOwner, parseTimeHint } from './extract.js';
import { recordsToMessages, formatTimestamp } from '../collect/convert.js';
import { createStubLlm } from './llm.js';

const TS = 1_700_000_000_000; // 2023-11-15 06:13:20 Asia/Shanghai / 2023-11-14T22:13:20Z

function msg({ index, speaker, text, time = '2026-01-01 10:00:00', ts, messageId = null }) {
  return {
    index,
    speaker,
    role: 'other',
    time,
    text,
    raw: `${speaker} ${time}\n${text}`,
    ts,
    messageId,
  };
}

function makeFakeStore() {
  const captured = [];
  return {
    captured,
    addParticipant: async () => {},
    addImpression: async (input) => {
      captured.push(input);
      return { id: captured.length };
    },
  };
}

function impression(evidence, extra = {}) {
  return {
    statement: '他认为目标人物很较真',
    dimension: 'personality',
    polarity: 'neutral',
    evidence,
    confidence: 0.9,
    spontaneity: 'spontaneous',
    ...extra,
  };
}

describe('evidence 归属：重复片段', () => {
  // 两条消息说了同一句话；旧实现会静默归给第一条（张三）
  const messages = [
    msg({ index: 0, speaker: '张三', text: '你这人就是太较真了', ts: TS, messageId: 'm-0' }),
    msg({ index: 1, speaker: '李四', text: '你这人就是太较真了', ts: TS, messageId: 'm-1' }),
    msg({ index: 2, speaker: '王五', text: '确实', ts: TS, messageId: 'm-2' }),
  ];

  it('resolveOwner：多条命中且无索引 → 拒绝归属，返回全部候选', () => {
    const r = resolveOwner(messages, '你这人就是太较真了', undefined);
    assert.equal(r.owner, null);
    assert.equal(r.reason, 'ambiguous-owner');
    assert.equal(r.candidates.length, 2);
  });

  it('resolveOwner：messageIndex 指向真实包含证据的消息 → 采信', () => {
    const r = resolveOwner(messages, '你这人就是太较真了', 2);
    assert.ok(r.owner);
    assert.equal(r.owner.speaker, '李四');
    assert.equal(r.verifiedBy, 'messageIndex');
  });

  it('resolveOwner：messageIndex 指向不含证据的消息 → 不采信，仍拒绝', () => {
    const r = resolveOwner(messages, '你这人就是太较真了', 3); // 王五那条
    assert.equal(r.owner, null);
    assert.equal(r.reason, 'ambiguous-owner');
  });

  it('extractImpressions：重复片段不落库，进 needsConfirmation', async () => {
    const store = makeFakeStore();
    const res = await extractImpressions(messages, {
      llm: createStubLlm(JSON.stringify({ impressions: [impression('你这人就是太较真了')] })),
      targetName: '大肥鱼',
      store,
      sourcePeer: 'group:1',
    });

    assert.equal(res.needsConfirmation.length, 1);
    assert.equal(res.needsConfirmation[0].reason, 'ambiguous-owner');
    assert.equal(res.needsConfirmation[0].candidates.length, 2);
    assert.equal(store.captured.length, 0, '归属不确定时绝不能落库');
    assert.equal(res.accepted, 0);
    assert.equal(res.rejected.length, 0, '不是「证据无效」，而是「等人确认」');
  });

  it('extractImpressions：模型给对了 messageIndex → 归属正确且带 evidenceRef', async () => {
    const store = makeFakeStore();
    const res = await extractImpressions(messages, {
      llm: createStubLlm(
        JSON.stringify({ impressions: [impression('你这人就是太较真了', { messageIndex: 2 })] })
      ),
      targetName: '大肥鱼',
      store,
      sourcePeer: 'group:1',
    });

    assert.equal(res.needsConfirmation.length, 0);
    assert.equal(res.accepted, 1);
    assert.equal(store.captured.length, 1);
    assert.equal(store.captured[0].sourcePeer, '李四', '归属到给出该句话的人');
    assert.equal(store.captured[0].evidenceRef, 'm-1', 'evidenceRef 用原始 messageId');
  });
});

describe('evidence 归属：跨消息片段', () => {
  const messages = [
    msg({ index: 0, speaker: '张三', text: '你这人真的很有意思', raw: '张三 2026-01-01 10:00:00\n你这人真的很有意思', ts: TS }),
    msg({ index: 1, speaker: '李四', text: '我觉得也是', raw: '李四 2026-01-01 10:00:00\n我觉得也是', ts: TS }),
  ];

  it('证据横跨两条消息的拼接边界 → cross-message，不自动归属', () => {
    const evidence = '很有意思\n李四 2026-01-01 10:00:00';
    const r = resolveOwner(messages, evidence, undefined);
    assert.equal(r.owner, null);
    assert.equal(r.reason, 'cross-message-evidence');
  });

  it('extractImpressions：跨消息证据进 needsConfirmation，不落库', async () => {
    const store = makeFakeStore();
    const res = await extractImpressions(messages, {
      llm: createStubLlm(
        JSON.stringify({ impressions: [impression('很有意思\n李四 2026-01-01 10:00:00')] })
      ),
      targetName: '大肥鱼',
      store,
      sourcePeer: 'group:1',
    });
    assert.equal(res.needsConfirmation.length, 1);
    assert.equal(res.needsConfirmation[0].reason, 'cross-message-evidence');
    assert.equal(store.captured.length, 0);
  });
});

describe('evidence 归属：唯一命中与时间', () => {
  it('唯一命中：归属正确、saidAt 直接用 epoch、evidenceRef 用 messageId', async () => {
    const messages = [msg({ index: 0, speaker: '张三', text: '你这人就是太较真了', ts: TS, messageId: 'wx-42' })];
    const store = makeFakeStore();
    const res = await extractImpressions(messages, {
      llm: createStubLlm(JSON.stringify({ impressions: [impression('你这人就是太较真了')] })),
      targetName: '大肥鱼',
      store,
      sourcePeer: 'group:1',
    });

    assert.equal(res.accepted, 1);
    assert.equal(store.captured.length, 1);
    assert.equal(store.captured[0].saidAt, TS, 'saidAt 必须是原 epoch，不经字符串往返');
    assert.equal(store.captured[0].evidenceRef, 'wx-42');
  });

  it('没有 messageId 时 evidenceRef 退化为「会话#序号」', async () => {
    const messages = [msg({ index: 0, speaker: '张三', text: '你这人就是太较真了', ts: TS })];
    const store = makeFakeStore();
    await extractImpressions(messages, {
      llm: createStubLlm(JSON.stringify({ impressions: [impression('你这人就是太较真了')] })),
      targetName: '大肥鱼',
      store,
      sourcePeer: 'group:1',
    });
    assert.equal(store.captured[0].evidenceRef, 'group:1#0');
  });

  it('时区往返：formatTimestamp 与 parseTimeHint 必须互逆（与运行时时区无关）', () => {
    // 旧实现：写入端本地时区格式化、读取端 Date.UTC 解析，在 UTC+8 上必然偏 8 小时。
    const text = formatTimestamp(TS);
    assert.equal(parseTimeHint(text), TS);
  });

  it('recordsToMessages 保留 epoch 与 messageId', () => {
    const groups = recordsToMessages([
      { ts: TS, peer: 'private:1', senderName: 'A', text: '你好', messageId: 'msg-1' },
    ]);
    const m = groups[0].messages[0];
    assert.equal(m.ts, TS);
    assert.equal(m.messageId, 'msg-1');
    assert.equal(parseTimeHint(m.time), TS);
  });
});

describe('evidence 模糊修复：生产路径必须安全失败', () => {
  const LONG_RAW_TEXT = '他这人做事特别认真细致从不马虎';

  it('模糊修复（相似度≥0.8）不自动落库，进 needsConfirmation', async () => {
    const messages = [
      msg({ index: 0, speaker: '张三', text: LONG_RAW_TEXT, ts: TS, messageId: 'm-fuzzy' }),
    ];
    const store = makeFakeStore();
    const res = await extractImpressions(messages, {
      llm: createStubLlm(
        JSON.stringify({ impressions: [impression('他这人做事特别认真细致从不马糊')] })
      ),
      targetName: '大肥鱼',
      store,
      sourcePeer: 'group:1',
    });

    assert.equal(store.captured.length, 0, '模糊修复绝不能自动落库');
    assert.equal(res.accepted, 0);
    assert.equal(res.needsConfirmation.length, 1);
    assert.equal(res.needsConfirmation[0].reason, 'fuzzy-evidence');
    assert.ok(res.needsConfirmation[0].score >= 0.8);
    assert.equal(res.rejected.length, 0, '不是「证据无效」，而是「待人工确认」');
  });

  it('空白归一化修复（非模糊）仍可直接落库', async () => {
    const messages = [
      msg({ index: 0, speaker: '张三', text: '他这人做事认真', ts: TS, messageId: 'm-ws' }),
    ];
    const store = makeFakeStore();
    const res = await extractImpressions(messages, {
      llm: createStubLlm(JSON.stringify({ impressions: [impression('他这人 做事认真')] })),
      targetName: '大肥鱼',
      store,
      sourcePeer: 'group:1',
    });

    assert.equal(res.needsConfirmation.length, 0);
    assert.equal(res.accepted, 1);
    assert.equal(res.repaired, 1, '空白修复要计入 repaired');
    assert.equal(store.captured.length, 1);
    assert.equal(store.captured[0].evidence, '他这人做事认真', '入库的是原文真实切片');
  });

  it('模糊修复 + 重复片段：仍然安全失败（不落库、不误归属）', async () => {
    const messages = [
      msg({ index: 0, speaker: '张三', text: LONG_RAW_TEXT, ts: TS, messageId: 'm-1' }),
      msg({ index: 1, speaker: '李四', text: LONG_RAW_TEXT, ts: TS, messageId: 'm-2' }),
    ];
    const store = makeFakeStore();
    const res = await extractImpressions(messages, {
      llm: createStubLlm(
        JSON.stringify({ impressions: [impression('他这人做事特别认真细致从不马糊')] })
      ),
      targetName: '大肥鱼',
      store,
      sourcePeer: 'group:1',
    });

    assert.equal(store.captured.length, 0);
    assert.equal(res.needsConfirmation.length, 1);
    assert.equal(res.needsConfirmation[0].reason, 'fuzzy-evidence');
  });
});
