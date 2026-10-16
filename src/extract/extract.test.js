import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { segment } from './segment.js';
import { selectCandidates } from './filter.js';
import {
  buildSystemPrompt,
  buildExtractionPrompt,
  parseLlmJson,
} from './prompt.js';
import { verifyEvidence } from './evidence.js';
import { extractImpressions } from './extract.js';
import { createStubLlm } from './llm.js';

describe('evidence 校验与修复', () => {
  const rawText = '甲：你这人就是太较真了\n乙：确实';

  it('精确匹配时 ok=true, repaired=false', () => {
    const r = verifyEvidence('你这人就是太较真了', rawText);
    assert.equal(r.ok, true);
    assert.equal(r.repaired, false);
    assert.equal(r.evidence, '你这人就是太较真了');
  });

  it('空白差异可修复，并返回 rawText 真实切片', () => {
    const wsRaw = '甲：你这人 就是\n太较真了';
    const r = verifyEvidence('你这人 就是 太较真了', wsRaw);
    assert.equal(r.ok, true);
    assert.equal(r.repaired, true);
    // 修复后的证据必须是原文真实子串
    assert.ok(wsRaw.includes(r.evidence));
  });

  it('轻微改写可模糊匹配修复，返回值仍是真实切片', () => {
    const r = verifyEvidence('你这人就是太较真把', rawText);
    assert.equal(r.ok, true);
    assert.equal(r.repaired, true);
    assert.ok(rawText.includes(r.evidence));
  });

  it('完全不存在时返回 ok=false 并给出原因', () => {
    const r = verifyEvidence('这句话在原文里根本找不到', rawText);
    assert.equal(r.ok, false);
    assert.match(r.reason, /no-match/);
  });

  it('evidence 过短返回 ok=false, reason=too-short', () => {
    const r = verifyEvidence('你这', rawText);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'too-short');
  });

  it('所有修复后的 evidence 都必须是 rawText 的子串', () => {
    const cases = [
      { raw: '甲：你 这\n人就是太较真了', ev: '你 这人就是太较真了' },
      { raw: '甲：你这人就是太较真了', ev: '你这人就是太较真' },
    ];
    for (const c of cases) {
      const r = verifyEvidence(c.ev, c.raw);
      assert.equal(r.ok, true);
      assert.ok(c.raw.includes(r.evidence), `修复后非子串: ${r.evidence}`);
    }
  });
});

describe('segment 消息切分', () => {
  const selfNames = ['我'];

  it('支持 5 种常见 QQ/微信导出格式', () => {
    const cases = [
      {
        input: '张三 2026-09-25 12:00:00\n内容',
        speaker: '张三',
        time: '2026-09-25 12:00:00',
        text: '内容',
      },
      {
        input: '张三(12345678) 12:00:00\n内容',
        speaker: '张三',
        time: '12:00:00',
        text: '内容',
      },
      {
        input: '[12:00] 张三：内容',
        speaker: '张三',
        time: '12:00',
        text: '内容',
      },
      {
        input: '张三：内容',
        speaker: '张三',
        time: null,
        text: '内容',
      },
    ];

    for (const c of cases) {
      const msgs = segment(c.input, { selfNames });
      assert.equal(msgs.length, 1, `格式失败: ${c.input}`);
      assert.equal(msgs[0].speaker, c.speaker);
      assert.equal(msgs[0].time, c.time);
      assert.equal(msgs[0].text, c.text);
    }
  });

  it('selfNames 命中时 role=self，忽略大小写和首尾空白', () => {
    const msgs = segment('  大肥鱼  ：你好', { selfNames: ['  大肥鱼  '] });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].speaker, '大肥鱼');
    assert.equal(msgs[0].role, 'self');
  });

  it('多行正文不被截断', () => {
    const msgs = segment('张三：第一行\n第二行\n\n李四：下一条');
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].text, '第一行\n第二行');
    assert.equal(msgs[1].text, '下一条');
  });
});

describe('filter 候选窗口', () => {
  const selfNames = ['我'];

  it('1v1 私聊里对方的消息成为候选', () => {
    const msgs = [
      { index: 0, speaker: '我', role: 'self', time: null, text: '在吗', raw: '我：在吗' },
      { index: 1, speaker: '朋友', role: 'other', time: null, text: '你这人挺靠谱', raw: '朋友：你这人挺靠谱' },
      { index: 2, speaker: '我', role: 'self', time: null, text: '哈哈', raw: '我：哈哈' },
    ];
    const cands = selectCandidates(msgs, { selfNames });
    assert.ok(cands.length >= 1);
    assert.ok(cands.some((c) => c.messages.some((m) => m.speaker === '朋友')));
  });

  it('群里提到 selfNames 的消息成为候选', () => {
    const msgs = [
      { index: 0, speaker: 'A', role: 'other', time: null, text: '大家好', raw: 'A：大家好' },
      { index: 1, speaker: 'B', role: 'other', time: null, text: '大肥鱼你人呢', raw: 'B：大肥鱼你人呢' },
      { index: 2, speaker: '我', role: 'self', time: null, text: '来了', raw: '我：来了' },
    ];
    const cands = selectCandidates(msgs, { selfNames: ['我', '大肥鱼'] });
    assert.ok(cands.length >= 1);
    assert.ok(cands.some((c) => c.messages.some((m) => m.speaker === 'B')));
  });

  it('重叠候选窗口被合并', () => {
    const msgs = [
      { index: 0, speaker: 'A', role: 'other', time: null, text: '1', raw: 'A：1' },
      { index: 1, speaker: '我', role: 'self', time: null, text: '2', raw: '我：2' },
      { index: 2, speaker: 'B', role: 'other', time: null, text: '大肥鱼太晚了', raw: 'B：大肥鱼太晚了' },
      { index: 3, speaker: 'C', role: 'other', time: null, text: '大肥鱼总是迟到', raw: 'C：大肥鱼总是迟到' },
    ];
    const cands = selectCandidates(msgs, { selfNames: ['我', '大肥鱼'] });
    assert.equal(cands.length, 1);
  });
});

describe('prompt 与 JSON 解析', () => {
  it('buildSystemPrompt 返回非空字符串', () => {
    assert.ok(buildSystemPrompt().length > 0);
  });

  it('buildExtractionPrompt 包含 targetName', () => {
    const msgs = segment('张三：内容');
    const prompt = buildExtractionPrompt({ messages: msgs }, { targetName: '大肥鱼' });
    assert.ok(prompt.includes('大肥鱼'));
  });

  it('parseLlmJson 处理 json 代码块、前后文字、尾随逗号', () => {
    const a = parseLlmJson('```json\n{"impressions":[{"a":1}]}\n```');
    assert.deepEqual(a, { impressions: [{ a: 1 }] });

    const b = parseLlmJson('Here is result:\n{"impressions":[]}\nHope it helps');
    assert.deepEqual(b, { impressions: [] });

    const c = parseLlmJson('{"impressions":[{"a":1,},]}');
    assert.deepEqual(c, { impressions: [{ a: 1 }] });
  });
});

describe('extract 主流程', () => {
  const targetName = '大肥鱼';
  const selfNames = ['我'];

  // 用 segment 生成，保证 raw 字段与 prompt 里的一致
  const makeMessages = () =>
    segment(
      '朋友：大肥鱼做事很认真\n我：谢谢\n朋友：大肥鱼你总是迟到',
      { selfNames },
    );

  it('桩 LLM 返回 1 条合法 + 1 条 evidence 不存在 → accepted=1, rejected=1', async () => {
    const llm = createStubLlm(
      JSON.stringify({
        impressions: [
          {
            statement: '朋友认为大肥鱼做事认真',
            dimension: 'personality',
            polarity: 'positive',
            evidence: '大肥鱼做事很认真',
            confidence: 0.9,
            spontaneity: 'spontaneous',
          },
          {
            statement: '朋友认为大肥鱼迟到',
            // 用合法维度，确保这条被拒的原因是 evidence（而不是 dimension）
            dimension: 'habit',
            polarity: 'negative',
            evidence: '这段文字不存在',
            confidence: 0.8,
            spontaneity: 'spontaneous',
          },
        ],
      }),
    );

    const res = await extractImpressions(makeMessages(), {
      llm,
      targetName,
      selfNames,
    });

    assert.equal(res.candidates, 1);
    assert.equal(res.llmCalls, 1);
    assert.equal(res.extracted, 2);
    assert.equal(res.accepted, 1);
    assert.equal(res.rejected.length, 1);
    assert.match(res.rejected[0].reason, /evidence/);
  });

  it('桩 LLM 返回非法 JSON → 进 errors，不抛到调用方', async () => {
    const llm = createStubLlm('this is not json');
    const res = await extractImpressions(makeMessages(), {
      llm,
      targetName,
      selfNames,
    });
    assert.equal(res.llmCalls, 1);
    assert.ok(res.errors.length > 0);
  });

  it('桩 LLM 返回 dimension 不在词表 → 该条进 rejected', async () => {
    const llm = createStubLlm(
      JSON.stringify({
        impressions: [
          {
            statement: '朋友认为大肥鱼迟到',
            dimension: 'not-a-real-dimension',
            polarity: 'negative',
            evidence: '大肥鱼你总是迟到',
            confidence: 0.8,
            spontaneity: 'spontaneous',
          },
        ],
      }),
    );

    const res = await extractImpressions(makeMessages(), {
      llm,
      targetName,
      selfNames,
    });

    assert.equal(res.rejected.length, 1);
    assert.match(res.rejected[0].reason, /dimension/);
    assert.equal(res.accepted, 0);
  });
});

describe('空输入与边界', () => {
  it('segment / filter / extract 在空输入下不崩溃', async () => {
    assert.deepEqual(segment(''), []);
    assert.deepEqual(selectCandidates([], { selfNames: ['我'] }), []);

    const res = await extractImpressions([], {
      llm: createStubLlm('{"impressions":[]}'),
      targetName: '大肥鱼',
      selfNames: ['我'],
    });

    assert.equal(res.candidates, 0);
    assert.equal(res.llmCalls, 0);
    assert.equal(res.accepted, 0);
    assert.deepEqual(res.errors, []);
  });
});
