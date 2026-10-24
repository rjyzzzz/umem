import { DIMENSIONS, POLARITIES, SPONTANEITY } from '../memory/constants.js';

/** 构建抽取用的 system prompt，明确输出格式与约束。 */
export function buildSystemPrompt() {
  return `你是一名严格的中文对话印象抽取助手。

任务：从给定的聊天记录中，抽取「他人对${'{targetName}'}的评价/印象」，并返回 JSON。

核心规则：
1. 只抽他人说的话，不抽 ${'{targetName}'} 自己说的话。
2. 每条印象必须包含以下字段：
   - statement：一句概括性陈述（第三人称，例如“他认为${'{targetName}'}做事很较真”）
   - dimension：必须从固定维度中选取：${DIMENSIONS.join('、')}
   - polarity：必须从固定值中选取：${POLARITIES.join('、')}
   - evidence：必须从「原文」中逐字复制的连续片段，不允许改写、补字、用省略号或总结
   - messageIndex：可选整数。你若能确定这段 evidence 出自哪一条消息，就填该条前面的 [#n] 编号（从 1 开始）；不确定就省略该字段，不要猜
   - confidence：0.0-1.0 的置信度
   - spontaneity：必须从固定值中选取：${SPONTANEITY.join('、')}
3. 若没有任何符合要求的评价，返回 {"impressions": []}。
4. 只输出合法 JSON，不要解释、不要 markdown 代码块、不要额外文字。

输出格式示例：
{"impressions":[{"statement":"他认为目标人物做事很较真","dimension":"personality","polarity":"neutral","evidence":"你这人就是太较真了","confidence":0.9,"spontaneity":"spontaneous"}]}`;
}

/**
 * 构建给 LLM 的任务 prompt（用户侧），把候选窗口的原文呈现出来。
 * @param {{ messages: Array<{raw: string}>, reason?: string }} window
 * @param {{ targetName: string }} opts
 * @returns {string}
 */
export function buildExtractionPrompt(window, { targetName }) {
  const messages = Array.isArray(window?.messages) ? window.messages : [];
  // 用每条消息的 raw 拼接，保证 evidence 出处与传给校验器的 rawText 一致。
  // ★ [#n] 只是提示词里的定位编号，不属于 raw，因此不会影响 evidence 的逐字校验。
  const rawText = messages
    .map((m, i) => `[#${i + 1}] ${m && typeof m.raw === 'string' ? m.raw : ''}`)
    .join('\n');

  return `目标人物：${targetName}
${window.reason ? `候选原因：${window.reason}` : ''}

以下是一段聊天记录。请只抽取他人对「${targetName}」的评价印象，并输出 JSON。

【聊天记录原文】
${rawText}

【要求】
- evidence 必须是上面原文里逐字复制的连续片段，严禁改写、补字、省略。
- 若你能确定 evidence 出自哪一条消息，请额外给出 messageIndex（即该条前面的 [#n] 编号）；不确定就省略，不要猜。
- 若无私下评价，返回 {"impressions": []}。
- 仅输出 JSON。`;
}

/**
 * 从 LLM 返回的原始文本里稳健地取出 JSON 对象。
 * @param {string} raw
 * @returns {object}
 */
export function parseLlmJson(raw) {
  if (typeof raw !== 'string') {
    throw new Error(`LLM 返回不是字符串：${String(raw).slice(0, 200)}`);
  }

  // 1. 去掉常见 markdown 代码块包裹（```json ... ``` 或 ``` ... ```）
  let text = raw.replace(/```(?:json)?\s*([\s\S]*?)\s*```/gi, '$1').trim();

  // 2. 去掉 BOM
  text = text.replace(/^\uFEFF/, '');

  // 3. 提取第一个 { 到最后一个 } 之间的内容
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace < firstBrace) {
    throw new Error(`无法从 LLM 输出中提取 JSON（缺少花括号）：${raw.slice(0, 200)}`);
  }
  text = text.slice(firstBrace, lastBrace + 1);

  // 4. 先尝试原样解析
  try {
    return JSON.parse(text);
  } catch {
    // 继续修复
  }

  // 5. 去掉尾随逗号：",}" -> "}" 与 ",]" -> "]"
  let repaired = text.replace(/,(?=\s*[}\]])/g, '');

  // 6. 尝试把单引号包裹的 key/value 转成双引号（尽力而为）
  // 这一步在中文场景下相对安全；若仍失败会抛出清晰错误。
  repaired = repaired.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, '"$1"');

  try {
    return JSON.parse(repaired);
  } catch {
    throw new Error(`LLM JSON 解析失败（已尝试清洗）：${raw.slice(0, 200)}`);
  }
}
