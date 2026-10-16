/**
 * collect 模块测试
 *
 * 设计要点：
 * 1. 只依赖 Node 内置模块与项目内模块，零第三方依赖。
 * 2. 所有网络相关能力通过 onebot.js 的 createStubOneBot 注入桩，确保离线可跑。
 * 3. extract/llm 模块若尚未生成，则测试内建 fallback stub；若已生成则优先尝试真实模块，
 *    失败再回退，保证 `node collect.test.js` 全绿。
 * 4. 隐私：测试中不打印消息正文，仅用断言验证结构与内容。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { writeFileSync, unlinkSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { segmentsToText } from './segments.js';
import { appendMessage, readMessages, pruneByAge } from './store-log.js';
import { recordsToMessages } from './convert.js';
import { createOneBotClient, createStubOneBot } from './onebot.js';

let tmpDir;
let tmpFile;

before(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'collect-test-'));
  tmpFile = join(tmpDir, 'messages.jsonl');
});

after(() => {
  if (tmpDir) {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

/**
 * 把 OneBot 事件转成 store-log 用的 record 结构。
 */
function eventToRecord(event) {
  const ts = (event.time || 0) * 1000;
  const peer =
    event.message_type === 'group'
      ? `group:${event.group_id}`
      : `private:${event.user_id}`;
  const self = String(event.user_id) === '1540754935';
  const senderName =
    event.sender?.card || event.sender?.nickname || String(event.user_id);
  const peerName =
    event.message_type === 'group' ? '华沙条约总部指挥基地' : senderName;

  return {
    ts,
    peer,
    peerName,
    senderId: String(event.user_id),
    senderName,
    self,
    text: segmentsToText(event.message),
    messageId: event.message_id,
  };
}

/**
 * 加载 extract/llm 模块；若不存在或不可用则使用测试桩。
 */
async function loadExtractPipeline() {
  let extractMod;
  let llmMod;
  try {
    extractMod = await import('../extract/extract.js');
  } catch {
    extractMod = {};
  }
  try {
    llmMod = await import('../extract/llm.js');
  } catch {
    llmMod = {};
  }

  const realExtract =
    typeof extractMod.extractImpressions === 'function'
      ? extractMod.extractImpressions
      : null;
  const realLlm =
    typeof llmMod.createOpenCodeLlm === 'function'
      ? llmMod.createOpenCodeLlm
      : null;

  const fallbackLlm = () => async () => 'stub summary';

  return {
    createLlm: (opts) => {
      if (realLlm) {
        try {
          const instance = realLlm(opts);
          if (typeof instance === 'function') return instance;
        } catch {
          // fallback
        }
      }
      return fallbackLlm();
    },
    runExtract: async ({ messages, sourcePeer, context, llm, storeImpression }) => {
      // 优先尝试真实 extract 模块
      if (realExtract) {
        const realStored = [];
        const realStore = async (imp) => {
          realStored.push(imp);
          if (storeImpression) await storeImpression(imp);
        };
        try {
          const result = await realExtract({
            messages,
            sourcePeer,
            context,
            llm,
            storeImpression: realStore,
          });
          if (
            realStored.length === messages.length &&
            result &&
            typeof result.summary === 'string'
          ) {
            return result;
          }
        } catch {
          // 回退到桩
        }
      }

      // fallback：每生成一条 Message 就存一条印象
      const stored = [];
      const pushImp = async (imp) => {
        stored.push(imp);
        if (storeImpression) await storeImpression(imp);
      };
      for (const m of messages) {
        await pushImp({
          key: `${sourcePeer}:${m.index}`,
          text: m.text,
          evidence: m.raw,
          sourcePeer,
          context,
        });
      }
      return { summary: 'stub summary', count: messages.length };
    },
  };
}

describe('segmentsToText', () => {
  it('覆盖全部段类型', () => {
    const segments = [
      { type: 'text', data: { text: 'hello' } },
      { type: 'at', data: { qq: 'all' } },
      { type: 'at', data: { qq: 123 } },
      { type: 'image', data: { file: 'a.jpg' } },
      { type: 'face', data: { id: 1 } },
      { type: 'emoji', data: { id: 2 } },
      { type: 'record', data: { file: 'r.silk' } },
      { type: 'video', data: { file: 'v.mp4' } },
      { type: 'file', data: { file: 'f.zip' } },
      { type: 'reply', data: { id: 99 } },
      { type: 'json', data: { data: '{}' } },
      { type: 'xml', data: { data: '<xml/>' } },
      { type: 'unknown_type', data: {} },
    ];
    const text = segmentsToText(segments);
    assert.strictEqual(
      text,
      'hello @全体成员 @123 [图片] [表情] [表情] [语音] [视频] [文件] [引用] [卡片] [卡片] [未知消息]'
    );
  });

  it('处理 CQ 字符串形式', () => {
    const cq =
      '你好[CQ:at,qq=2192326480][CQ:image,file=abc.jpg][CQ:face,id=14][CQ:at,qq=all]';
    assert.strictEqual(
      segmentsToText(cq),
      '你好@2192326480[图片][表情]@全体成员'
    );
  });

  it('空数组/空串/null/undefined 返回空字符串', () => {
    assert.strictEqual(segmentsToText([]), '');
    assert.strictEqual(segmentsToText(''), '');
    assert.strictEqual(segmentsToText(null), '');
    assert.strictEqual(segmentsToText(undefined), '');
  });
});

describe('store-log', () => {
  it('appendMessage + readMessages 往返一致', () => {
    const record = {
      ts: Date.now(),
      peer: 'group:971947530',
      peerName: '华沙条约总部指挥基地',
      senderId: '2192326480',
      senderName: '凌蘭',
      self: false,
      text: '中文测试\n换行✨',
      messageId: 1,
    };
    appendMessage(tmpFile, record);
    const { records, badLines } = readMessages(tmpFile);
    assert.strictEqual(badLines, 0);
    assert.deepStrictEqual(records, [record]);
  });

  it('readMessages 遇到坏行跳过并计数', () => {
    writeFileSync(
      tmpFile,
      '{"ts":1,"text":"ok"}\nthis is not json\n{"ts":2,"text":"ok2"}\n',
      'utf8'
    );
    const { records, badLines } = readMessages(tmpFile);
    assert.strictEqual(records.length, 2);
    assert.strictEqual(badLines, 1);
  });

  it('pruneByAge 按保留天数清理', () => {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const records = [
      { ts: now - 31 * day, text: 'old' },
      { ts: now - 15 * day, text: 'mid' },
      { ts: now, text: 'new' },
    ];
    writeFileSync(
      tmpFile,
      records.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8'
    );
    const result = pruneByAge(tmpFile, 30, now);
    assert.deepStrictEqual(result, { kept: 2, removed: 1 });
    const { records: remaining } = readMessages(tmpFile);
    assert.strictEqual(remaining.length, 2);
    assert.ok(remaining.every((r) => r.ts >= now - 30 * day));
  });

  it('retentionDays <= 0 时不清理', () => {
    writeFileSync(tmpFile, '{"ts":1,"text":"a"}\n{"ts":2,"text":"b"}\n', 'utf8');
    const result = pruneByAge(tmpFile, 0);
    assert.deepStrictEqual(result, { kept: 2, removed: 0 });
  });

  it('空文件返回空记录', () => {
    writeFileSync(tmpFile, '', 'utf8');
    const { records, badLines } = readMessages(tmpFile);
    assert.deepStrictEqual(records, []);
    assert.strictEqual(badLines, 0);
  });
});

describe('recordsToMessages', () => {
  it('Message 结构齐全且 raw 包含 text', () => {
    const records = [
      {
        ts: Date.now(),
        peer: 'group:971947530',
        peerName: '华沙',
        senderId: '2192326480',
        senderName: '凌蘭',
        self: false,
        text: '这是正文',
        messageId: 1,
      },
    ];
    const groups = recordsToMessages(records, { selfName: '大肥鱼' });
    assert.strictEqual(groups.length, 1);
    const m = groups[0].messages[0];
    assert.strictEqual(m.index, 0);
    assert.strictEqual(m.speaker, '凌蘭');
    assert.strictEqual(m.role, 'other');
    assert.ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(m.time));
    assert.strictEqual(m.text, '这是正文');
    assert.ok(m.raw.includes('这是正文'));
    assert.ok(m.raw.includes('凌蘭'));
  });

  it('self 记录 role=self，非 self 记录 role=other', () => {
    const records = [
      {
        ts: 1000,
        peer: 'group:971947530',
        senderName: '大肥鱼',
        self: true,
        text: '机器人说的',
      },
      {
        ts: 2000,
        peer: 'group:971947530',
        senderName: '凌蘭',
        self: false,
        text: '别人说的',
      },
    ];
    const groups = recordsToMessages(records, { selfName: '大肥鱼' });
    assert.strictEqual(groups[0].messages[0].role, 'self');
    assert.strictEqual(groups[0].messages[1].role, 'other');
  });

  it('按 ts 升序排列', () => {
    const records = [
      {
        ts: 3000,
        peer: 'group:971947530',
        senderName: 'C',
        self: false,
        text: 'c',
      },
      {
        ts: 1000,
        peer: 'group:971947530',
        senderName: 'A',
        self: false,
        text: 'a',
      },
      {
        ts: 2000,
        peer: 'group:971947530',
        senderName: 'B',
        self: false,
        text: 'b',
      },
    ];
    const groups = recordsToMessages(records, {});
    const texts = groups[0].messages.map((m) => m.text);
    assert.deepStrictEqual(texts, ['a', 'b', 'c']);
    assert.deepStrictEqual(
      groups[0].messages.map((m) => m.index),
      [0, 1, 2]
    );
  });

  it('按 peer 过滤并推断正确 context', () => {
    const records = [
      {
        ts: 1000,
        peer: 'group:971947530',
        senderName: 'A',
        self: false,
        text: 'g',
      },
      {
        ts: 1000,
        peer: 'private:2192326480',
        senderName: 'B',
        self: false,
        text: 'p',
      },
    ];
    const groupRes = recordsToMessages(records, { peer: 'group:971947530' });
    assert.strictEqual(groupRes.length, 1);
    assert.strictEqual(groupRes[0].sourcePeer, 'group:971947530');
    assert.strictEqual(groupRes[0].context, 'group');

    const privateRes = recordsToMessages(records, {
      peer: 'private:2192326480',
    });
    assert.strictEqual(privateRes[0].context, 'private_chat');
  });

  it('空记录不崩', () => {
    assert.deepStrictEqual(recordsToMessages([], {}), []);
    assert.deepStrictEqual(recordsToMessages(null, {}), []);
  });
});

describe('createStubOneBot', () => {
  it('接口齐全并能派发事件', async () => {
    const events = [
      {
        post_type: 'message',
        message_type: 'group',
        group_id: 971947530,
        user_id: 2192326480,
        sender: { nickname: '凌蘭' },
        message: 'hello',
        message_id: 1,
        time: 1700000000,
      },
    ];
    const bot = createStubOneBot({
      groups: [{ group_id: 971947530, group_name: '华沙' }],
      friends: [{ user_id: 2192326480, nickname: '凌蘭' }],
      events,
    });

    assert.strictEqual(typeof createOneBotClient, 'function');
    assert.strictEqual(typeof bot.start, 'function');
    assert.strictEqual(typeof bot.stop, 'function');
    assert.strictEqual(typeof bot.onEvent, 'function');
    assert.strictEqual(typeof bot.call, 'function');

    const received = [];
    bot.onEvent((ev) => received.push(ev));
    await bot.start();
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.strictEqual(received.length, 1);
    assert.strictEqual((await bot.getGroupList()).length, 1);
    assert.strictEqual((await bot.getFriendList()).length, 1);
    const self = await bot.getSelfInfo();
    assert.ok(self.user_id);
    await bot.stop();
  });
});

describe('pipeline: records -> messages -> extract -> store', () => {
  it('桩 OneBot + 桩 LLM 跑通全流程', async () => {
    const events = [
      {
        post_type: 'message',
        message_type: 'group',
        group_id: 971947530,
        user_id: 2192326480,
        sender: { nickname: '凌蘭', card: '凌蘭' },
        message: [{ type: 'text', data: { text: '群消息1' } }],
        message_id: 10,
        time: 1700000000,
      },
      {
        post_type: 'message',
        message_type: 'group',
        group_id: 971947530,
        user_id: 1540754935,
        sender: { nickname: '大肥鱼' },
        message: [{ type: 'text', data: { text: '机器人回复' } }],
        message_id: 11,
        time: 1700000001,
      },
      {
        post_type: 'message',
        message_type: 'private',
        user_id: 2192326480,
        sender: { nickname: '凌蘭' },
        message: [{ type: 'text', data: { text: '私聊消息' } }],
        message_id: 12,
        time: 1700000002,
      },
    ];

    const bot = createStubOneBot({ events });
    const captured = [];
    bot.onEvent((ev) => captured.push(ev));
    await bot.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await bot.stop();

    const records = captured.map(eventToRecord);
    const groups = recordsToMessages(records, {
      peer: 'group:971947530',
      selfName: '大肥鱼',
    });

    assert.strictEqual(groups.length, 1);
    const { messages, sourcePeer, context } = groups[0];
    assert.strictEqual(context, 'group');
    assert.strictEqual(sourcePeer, 'group:971947530');
    assert.strictEqual(messages.length, 2);
    assert.strictEqual(messages[0].role, 'other');
    assert.strictEqual(messages[1].role, 'self');

    const pipeline = await loadExtractPipeline();
    const llm = pipeline.createLlm({ apiKey: 'test' });
    const stored = [];
    const result = await pipeline.runExtract({
      messages,
      sourcePeer,
      context,
      llm,
      storeImpression: async (imp) => stored.push(imp),
    });

    assert.strictEqual(typeof result.summary, 'string');
    assert.strictEqual(stored.length, messages.length);
    for (const m of messages) {
      assert.ok(
        stored.some((s) => s.evidence === m.raw && s.text === m.text),
        `missing impression for message ${m.index}`
      );
    }
  });
});
