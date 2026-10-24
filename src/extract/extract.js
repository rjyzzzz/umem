import { selectCandidates } from './filter.js';
import {
  buildSystemPrompt,
  buildExtractionPrompt,
  parseLlmJson,
} from './prompt.js';
import { verifyEvidence } from './evidence.js';
import { DIMENSIONS, POLARITIES, SPONTANEITY } from '../memory/constants.js';

/**
 * 校验单条印象的字段。
 *
 * 关键决策：
 *   - 除契约明确要求的 dimension/polarity/statement 外，
 *     confidence 与 spontaneity 也做校验；缺失或越界就拒绝，
 *     避免把不完整的数据写进记忆库。
 */
function validateImpression(imp) {
  if (!imp || typeof imp !== 'object') {
    return { valid: false, reason: 'not-an-object' };
  }

  if (typeof imp.statement !== 'string' || imp.statement.trim().length === 0) {
    return { valid: false, reason: 'empty-statement' };
  }

  if (!DIMENSIONS.includes(imp.dimension)) {
    return { valid: false, reason: `invalid-dimension:${imp.dimension}` };
  }

  if (!POLARITIES.includes(imp.polarity)) {
    return { valid: false, reason: `invalid-polarity:${imp.polarity}` };
  }

  if (typeof imp.evidence !== 'string' || imp.evidence.length === 0) {
    return { valid: false, reason: 'empty-evidence' };
  }

  if (
    typeof imp.confidence !== 'number' ||
    imp.confidence < 0 ||
    imp.confidence > 1
  ) {
    return { valid: false, reason: 'bad-confidence' };
  }

  if (!SPONTANEITY.includes(imp.spontaneity)) {
    return {
      valid: false,
      reason: `invalid-spontaneity:${imp.spontaneity}`,
    };
  }

  return { valid: true };
}

/**
 * 主流程：把聊天记录转成候选窗口，交给 LLM 抽取印象，再校验、修复 evidence，
 * 最后可选写入 ImpressionStore。
 *
 * @param {import('./segment.js').Message[]} messages
 * @param {object} opts
 * @param {Function} opts.llm 必填，可注入的 LLM 调用函数
 * @param {string} opts.targetName 目标人物称呼
 * @param {string[]} opts.selfNames
 * @param {object} opts.store ImpressionStore 实例（可选）
 * @param {string} opts.sourcePeer 来源标识（store 写入时需要）
 * @param {string} opts.context 场景
 * @returns {Promise<object>}
 */
export async function extractImpressions(
  messages,
  {
    llm,
    targetName,
    selfNames = [],
    store,
    sourcePeer,
    context = 'user_reported',
    // ★ 来源归属解析：决定这条印象算「谁说的」。
    //   实测踩到的严重 bug：若整批消息统一用一个 sourcePeer，
    //   张三、李四、王五的印象会全被算成同一个来源，
    //   使「独立来源人数」恒为 1 —— 而按人数加权正是本课题的核心度量。
    //   所以默认改为「按 evidence 落在哪条消息上，反查该消息的发言人」。
    peerResolver = null,
  } = {},
) {
  if (typeof llm !== 'function') {
    throw new TypeError('opts.llm 必须是可调用的 LLM 函数');
  }
  if (typeof targetName !== 'string' || targetName.trim().length === 0) {
    throw new TypeError('opts.targetName 必填');
  }

  const result = {
    candidates: 0,
    llmCalls: 0,
    extracted: 0,
    accepted: 0,
    rejected: [],
    repaired: 0,
    stored: [],
    errors: [],
    // ★ 归属无法安全确定的条目：不落库，交给人/上游确认（绝不静默归给第一个人）。
    //   每条形如 { impression, evidence, reason, candidates:[{index,messageId,speaker}] }
    needsConfirmation: [],
  };

  // 1. 选出候选窗口
  const windows = selectCandidates(messages, { selfNames });
  result.candidates = windows.length;

  const systemPrompt = buildSystemPrompt();

  // 2. 如果最终要入库，先尝试登记来源参与者。
  //    这里 catch 住重复注册等错误，避免流程中断；
  //    但若是非重复性错误，会记录到 errors 中便于审计。
  if (store && sourcePeer) {
    try {
      await store.addParticipant({ peerId: sourcePeer });
    } catch (err) {
      const msg = err?.message || String(err);
      // SQLite 唯一冲突或业务层已存在都不算致命错误
      if (!/UNIQUE|already exists|already registered/i.test(msg)) {
        result.errors.push(`register-participant:${msg}`);
      }
    }
  }

  // 3. 逐个窗口调用 LLM 抽取
  for (const window of windows) {
    try {
      // 窗口原文必须与 prompt.js 里拼接给 LLM 的原文完全一致，
      // 这样 evidence 校验才能对应回真实出处。
      const rawText = window.messages
        .map((m) => (m && typeof m.raw === 'string' ? m.raw : ''))
        .join('\n');

      const userPrompt = buildExtractionPrompt(window, { targetName });
      const llmRaw = await llm(userPrompt, { system: systemPrompt });
      result.llmCalls += 1;

      const parsed = parseLlmJson(llmRaw);
      const impressions = Array.isArray(parsed?.impressions)
        ? parsed.impressions
        : [];

      result.extracted += impressions.length;

      // 4. 逐条校验与修复
      for (const imp of impressions) {
        const validation = validateImpression(imp);
        if (!validation.valid) {
          result.rejected.push({
            impression: imp,
            reason: validation.reason,
          });
          continue;
        }

        const ev = verifyEvidence(imp.evidence, rawText);
        if (!ev.ok) {
          result.rejected.push({
            impression: imp,
            reason: `evidence:${ev.reason}`,
          });
          continue;
        }

        // ★ 模糊修复（相似度 ≥ 0.8）只作为「候选」，不能自动落库：
        //   它意味着 evidence 与原文并不逐字相同，归属和内容都需要人工确认。
        //   精确匹配与空白归一化匹配（repaired 但没有 fuzzy）仍然可以直接入库。
        if (ev.fuzzy) {
          result.needsConfirmation.push({
            impression: imp,
            evidence: ev.evidence,
            reason: 'fuzzy-evidence',
            score: ev.score,
            candidates: [],
          });
          continue;
        }

        if (ev.repaired) {
          result.repaired += 1;
        }

        const fixedEvidence = ev.evidence;

        // 4.5 ★ 解析这条印象的来源（谁说的）
        //     只在「唯一命中」或「模型给的 messageIndex 能被证据验证」时才归属；
        //     多条消息都包含同一片段 → 拒绝自动归属，进 needsConfirmation。
        //     旧实现取「第一条包含 evidence 的消息」，两人说过同一句话时会静默归错人。
        const ownerInfo = resolveOwner(window.messages, fixedEvidence, imp.messageIndex);
        if (!ownerInfo.owner) {
          result.needsConfirmation.push({
            impression: imp,
            evidence: fixedEvidence,
            reason: ownerInfo.reason,
            candidates: (ownerInfo.candidates || []).map((m) => ({
              index: m.index ?? null,
              messageId: m.messageId ?? null,
              speaker: m.speaker ?? null,
            })),
          });
          continue;
        }

        const owner = ownerInfo.owner;
        // evidenceRef：优先用原始消息 id（采集记录里已有），否则退化为「会话#序号」。
        const evidenceRef = owner.messageId != null
          ? String(owner.messageId)
          : `${sourcePeer ?? 'unknown'}#${owner.index ?? '?'}`;

        let peerForThis = sourcePeer;
        if (owner && owner.speaker) {
          peerForThis = typeof peerResolver === 'function'
            ? peerResolver(owner.speaker, owner)
            : owner.speaker;
        }

        // 5. 写入记忆库（可选）
        if (store && peerForThis) {
          try {
            // 每个来源都要单独登记（知情同意是按人计算的）
            await store.addParticipant({ peerId: peerForThis });
          } catch (err) {
            const msg = err?.message || String(err);
            if (!/UNIQUE|already exists|already registered/i.test(msg)) {
              result.errors.push(`register-participant:${msg}`);
            }
          }
          try {
            const id = await store.addImpression(
              {
                sourcePeer: peerForThis,
                target: targetName,
                statement: imp.statement.trim(),
                dimension: imp.dimension,
                polarity: imp.polarity,
                evidence: fixedEvidence,
                evidenceRef,
                context,
                spontaneity: imp.spontaneity,
                confidence: imp.confidence,
                // ★ 时间一律优先用 epoch（convert.js 已把记录的 ts 带下来）；
                //   只有没有 ts 的历史消息才回退解析展示用时间串（解析口径见 parseTimeHint）。
                saidAt: Number.isFinite(owner.ts)
                  ? owner.ts
                  : (owner.time ? parseTimeHint(owner.time) : null),
              },
              rawText,
            );
            result.stored.push(id);
            result.accepted += 1;
          } catch (err) {
            result.rejected.push({
              impression: imp,
              reason: `store:${err?.message || String(err)}`,
            });
          }
        } else {
          result.accepted += 1;
        }
      }
    } catch (err) {
      // 单个窗口失败不能中断整体流程，错误进 errors 数组。
      result.errors.push(err?.message || String(err));
    }
  }

  return result;
}

/**
 * 找出 evidence 落在窗口里的【全部】消息。
 *
 * 匹配策略（从严到宽）：1) 消息 raw 包含 evidence；2) 消息 text 包含 evidence。
 * 关键：两种都返回全部命中，绝不取第一条 —— 取第一条正是「重复片段归错人」的根因。
 *
 * @returns {{matches: object[], via: 'raw'|'text'|'none'}}
 */
function matchMessages(messages, evidence) {
  const rawMatches = messages.filter(
    (m) => m && typeof m.raw === 'string' && m.raw.includes(evidence)
  );
  if (rawMatches.length > 0) return { matches: rawMatches, via: 'raw' };

  const textMatches = messages.filter(
    (m) => m && typeof m.text === 'string' && m.text.includes(evidence)
  );
  if (textMatches.length > 0) return { matches: textMatches, via: 'text' };

  return { matches: [], via: 'none' };
}

/**
 * 解析 evidence 的归属消息。
 *
 * 规则（从严）：
 * 1. 唯一命中 → 直接归属；
 * 2. 多条命中 → 只有当模型给出了 messageIndex、且该消息确实在候选集里
 *    （等于用 evidence 验证过这个 id）才据此定夺；否则拒绝自动归属；
 * 3. 一条都不命中，但 evidence 已通过 verifyEvidence（说明它跨了两条消息的拼接边界）
 *    → 拒绝自动归属，标记 cross-message-evidence。
 *
 * 为什么要验证 messageIndex：模型返回的 id 不可信，只有「该 id 的消息确实包含这段证据」
 * 才算验证通过；验证不过就当作没给，绝不拿它硬套。
 *
 * @param {object[]} messages
 * @param {string} evidence 已通过 verifyEvidence 的逐字片段
 * @param {number|undefined} hintIndex 模型给的 1-based 消息序号
 */
export function resolveOwner(messages, evidence, hintIndex) {
  if (!Array.isArray(messages) || typeof evidence !== 'string' || evidence === '') {
    return { owner: null, reason: 'empty-evidence', candidates: [] };
  }

  const { matches, via } = matchMessages(messages, evidence);

  if (matches.length === 0) {
    return { owner: null, reason: 'cross-message-evidence', candidates: [], via };
  }

  if (matches.length === 1) {
    return { owner: matches[0], reason: 'ok', candidates: matches, via, verifiedBy: via };
  }

  const hint = Number(hintIndex);
  if (Number.isInteger(hint) && hint >= 1 && hint <= messages.length) {
    const candidate = messages[hint - 1];
    if (candidate && matches.includes(candidate)) {
      return {
        owner: candidate,
        reason: 'ok',
        candidates: matches,
        via,
        verifiedBy: 'messageIndex',
      };
    }
  }

  return { owner: null, reason: 'ambiguous-owner', candidates: matches, via };
}

/**
 * 把各种时间戳文本尽量转成 epoch ms；识别不了返回 null。
 * 支持 `YYYY-MM-DD HH:MM(:SS)` 与纯 `HH:MM(:SS)`（纯时间没有日期，无法定位到具体日期，返回 null）。
 *
 * ★ 时区口径必须与 collect/convert.js 的 formatTimestamp() 一致（本地时区）：
 *   历史上这里用 Date.UTC()，而写入端按本地时区格式化，UTC+8 机器上会静默偏 8 小时。
 *   新管线已不再走「格式化 → 解析」，此函数只用于没有 ts 的历史数据。
 */
export function parseTimeHint(timeText) {
  if (typeof timeText !== 'string') return null;
  const m = timeText.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  const ms = new Date(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(s ?? 0)
  ).getTime();
  return Number.isFinite(ms) ? ms : null;
}
