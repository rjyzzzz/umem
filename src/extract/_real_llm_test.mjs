// 真实 LLM 探针 —— ★ 默认跳过，不是离线回归测试 ★
//
// 它会联网、把聊天样本发送给外部模型并消耗额度，因此：
//   1. 只有显式设置 `UMEM_REAL_LLM=1` 才执行；
//   2. 普通测试命令（`npm test` / scripts/run-tests.mjs）只跑 `*.test.js`，不会包含本文件；
//   3. 直接执行时若未设置该变量，打印 skip 并以退出码 0 结束；
//   4. P8 之后还必须设置 `UMEM_LLM_ENABLED=1`、完整的 `UMEM_LLM_RETENTION_POLICY`
//      与持久审计 `UMEM_LLM_EGRESS_DB`，否则创建客户端会以
//      `LLM_EGRESS_SINK_REQUIRED` / `LLM_RETENTION_POLICY_*` 拒绝。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { segment } from './segment.js';
import { extractImpressions } from './extract.js';
import { createOpenCodeLlm } from './llm.js';
import { ImpressionStore } from '../memory/index.js';

/** 是否允许执行真实外部调用（供测试与入口共用）。 */
export function shouldRunRealLlm(env = process.env) {
  return String(env.UMEM_REAL_LLM ?? '') === '1';
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  if (!shouldRunRealLlm()) {
    console.log('[skip] 真实 LLM 探针默认不执行：未设置 UMEM_REAL_LLM=1。');
    console.log('       它会联网并发送聊天样本到外部模型，不属于离线回归测试。');
    process.exit(0);
  }
  await main();
}

async function main() {
  const MODEL = process.argv[2] ?? 'deepseek-v4.1-flash';
  console.log(`=== 真实 LLM 验证（model=${MODEL}）===\n`);

  const txt = readFileSync(new URL('./fixtures/sample-chat.txt', import.meta.url), 'utf8');
  const msgs = segment(txt, { selfNames: ['我', '大肥鱼'] });
  console.log(`输入：${msgs.length} 条消息`);

  const llm = createOpenCodeLlm({ model: MODEL });
  const store = new ImpressionStore({ dbPath: ':memory:' });

  const t0 = Date.now();
  let res;
  try {
    res = await extractImpressions(msgs, {
      llm,
      targetName: '大肥鱼',
      selfNames: ['我', '大肥鱼'],
      store,
      sourcePeer: 'peer:真实测试',
      context: 'private_chat',
    });
  } catch (e) {
    console.log(`\n❌ 调用失败：${e.message}`);
    process.exit(2);
  }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);

  console.log(`\n=== 结果（耗时 ${secs}s）===`);
  console.log(`  LLM 调用   : ${res.llmCalls}`);
  console.log(`  抽取条数   : ${res.extracted}`);
  console.log(`  接受       : ${res.accepted}`);
  console.log(`  evidence修复: ${res.repaired}`);
  console.log(`  拒绝       : ${res.rejected.length}`);
  for (const r of res.rejected) {
    console.log(`      - [${r.reason}] ${String(r.impression?.statement ?? '').slice(0, 40)}`);
  }
  console.log(`  错误       : ${res.errors.length ? res.errors.join(' | ').slice(0, 200) : '无'}`);

  console.log('\n=== 入库的印象（含 evidence 溯源与来源归属）===');
  // ★ 来源归属现在是「按 evidence 反查真实发言人」，所以查全部而不是按传入的 sourcePeer
  const rows = store._store.db
    .prepare("SELECT * FROM impression WHERE status='active' ORDER BY source_peer")
    .all();
  for (const r of rows) {
    const traceable = txt.includes(r.evidence);
    console.log(`  ${traceable ? '✅' : '❌'} [${r.source_peer}] [${r.dimension}/${r.polarity}] ${r.statement}`);
    console.log(`       证据：「${r.evidence}」  (confidence=${r.confidence}, ${r.spontaneity})`);
  }
  const peers = [...new Set(rows.map((r) => r.source_peer))];
  console.log(`\n  识别出 ${peers.length} 个不同来源：${peers.join('、')}`);

  console.log('\n=== 画像报告 ===');
  console.log(store.renderReport(store.buildPersona()));

  console.log('\n=== 真实性校验 ===');
  const bad = rows.filter((r) => !txt.includes(r.evidence));
  if (bad.length === 0 && rows.length > 0) {
    console.log(`  ✅ 全部 ${rows.length} 条 evidence 都能在原文中找到`);
  } else if (rows.length === 0) {
    console.log('  ⚠️ 一条都没入库（可能模型返回空，或全部被拒）');
  } else {
    console.log(`  ❌ ${bad.length} 条 evidence 无法溯源！`);
    process.exit(1);
  }
  store.close();
}
