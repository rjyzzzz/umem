// 纯文本归一化：把模型"本该是数组、却写成字符串"的发消息参数修回来。
//
// 从 bridge.js 抽出来是为了能单测（脚本型模块一 import 就会启动桥接，
// 没法直接测里面的函数；本项目已有 umem-client.js 这类"纯函数单独放 + 测试脚本"的先例）。

/**
 * 把 `messages` 参数归一成「一条或多条」。四种形态都要认：
 *
 *   1) 合法 JSON 数组          `["a","b"]`
 *   2) 合法 JSON 字符串        `"a"`
 *   3) 缺方括号但带引号逗号    `"a","b"`
 *   4) ★ 只丢了【开头】方括号   `a", "b", "c"]`      ← 2026-09-30 实测补的
 *
 * 第 4 种是真实事故：优香回老师时写成
 *   `哦？…可值不少分啊", "具体哪里有意思？…", "还没上手开不要紧，…"]`
 * 前两支都救不了（不以 `"` 开头、也不是合法 JSON），于是**整段连引号带 `"]` 被当成一条消息发出去**，
 * 用户看到的就是"消息是乱的"。她自己也在思考里发现了（"确认了：发出的消息是乱的"）。
 *
 * 第 4 支只认强特征（**以 `"]` 结尾** 且含 `", "`），避免误伤正文里正常出现的引号。
 */
export function normalizeRawMessages(rawMessages) {
  if (typeof rawMessages !== 'string') return rawMessages;
  const trimmed = rawMessages.trim();
  if (!trimmed) return rawMessages;

  // 1) 整体就是合法 JSON：`["a","b"]` 或 `"a"`
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed.map(String);
    if (typeof parsed === 'string') return parsed;
  } catch {}

  // 2) `"a","b"`：套上方括号就是合法 JSON 数组
  if (trimmed.startsWith('"')) {
    try {
      const wrapped = JSON.parse(`[${trimmed}]`);
      if (Array.isArray(wrapped) && wrapped.length > 1) return wrapped.map(String);
    } catch {}
  }

  // 4) 丢了开头的 `[`：`a", "b", "c"]`
  if (trimmed.endsWith('"]')) {
    const body = trimmed.slice(0, -2);
    const parts = body.split('", "').map((s) => s.replace(/^"|"$/g, '').trim()).filter(Boolean);
    if (parts.length > 1) return parts;
    if (parts.length === 1) return parts[0];
  }

  return rawMessages;
}
