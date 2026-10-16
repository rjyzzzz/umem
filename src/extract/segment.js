/**
 * 把聊天文本切成结构化消息。
 * @param {string} text 原始聊天记录文本
 * @param {object} opts
 * @param {string[]} opts.selfNames 代表「用户本人」的称呼
 * @returns {Message[]}
 */

/**
 * @typedef {object} Message
 * @property {number} index
 * @property {string|null} speaker
 * @property {'self'|'other'|'unknown'} role
 * @property {string|null} time
 * @property {string} text
 * @property {string} raw
 */

// ★ 允许**名字前后有空白**、且冒号前也可有空白：
//   实测踩到 `  大肥鱼  ：你好` 这种手写转录格式，原正则（名字内不得含空白、
//   冒号必须紧贴名字）会识别不出，导致 speaker=null、role 全错。
//   注：这不会误伤正文，因为名字部分仍不允许含空白，`我觉得 这个：好` 匹配不上。
const COLON_RE = /^\s*([^：:\s\n]+?)\s*[：:]\s*(.*)$/;

// [12:00] 张三：内容
const BRACKET_TIME_RE = /^\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s*([^：:\[\]\n]+?)[：:]\s*(.*)$/;

// 张三 2026-09-25 12:00:00
const DATETIME_SPEAKER_RE = /^(.*?)\s+(\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}(?::\d{2})?)\s*$/;

// ★ 只有时间、没有日期：`张三 12:05:00` / `李四(87654321) 12:05`
//   实测踩到的 bug：QQ 导出里两种格式混用，缺这条会把该发言人整条消息
//   吞进上一条（漏消息 = 漏印象）。
//   为防把正文行误判成发言人行，加两条约束：
//     ① 名字部分不超过 30 字符
//     ② 名字部分不含句读标点（。！？，、；）
//   另：时间必须紧贴行尾，所以「明天 12:30 开会」不会误匹配。
const TIME_ONLY_SPEAKER_RE = /^([^。！？，、；\n]{1,30}?)\s+(\d{1,2}:\d{2}(?::\d{2})?)\s*$/;

/**
 * 去掉首尾空白以及 QQ 号后缀，这样 selfNames 更容易命中。
 */
function cleanSpeaker(name) {
  return name
    .trim()
    .replace(/[(（]\d+[)）]\s*$/g, '')
    .trim();
}

/**
 * 识别单行发言人。
 * 先匹配带明确时间戳的格式，再匹配普通冒号格式，减少误伤正文。
 */
function parseSpeakerLine(line) {
  let m = line.match(BRACKET_TIME_RE);
  if (m) {
    return { speaker: cleanSpeaker(m[2]), time: m[1], body: m[3] };
  }

  // ★ 顺序按「特异性」排：完整日期 > 只有时间 > 冒号兜底。
  //   实测踩到的 bug：若 TIME_ONLY 排在 DATETIME 前，
  //   `我 2026-09-25 12:01:00` 会被 TIME_ONLY 抢走（把 `我 2026-09-25` 当名字），
  //   于是发言人和 role 全错。
  m = line.match(DATETIME_SPEAKER_RE);
  if (m && m[1].trim()) {
    return { speaker: cleanSpeaker(m[1]), time: m[2], body: '' };
  }

  m = line.match(TIME_ONLY_SPEAKER_RE);
  if (m && m[1].trim()) {
    return { speaker: cleanSpeaker(m[1]), time: m[2], body: '' };
  }

  m = line.match(COLON_RE);
  if (m && m[1].trim()) {
    return { speaker: cleanSpeaker(m[1]), time: null, body: m[2] };
  }

  return null;
}

export function segment(text, { selfNames = [] } = {}) {
  if (typeof text !== 'string' || text.trim() === '') {
    return [];
  }

  const normalizedSelf = selfNames
    .map((n) => String(n).trim().toLowerCase())
    .filter(Boolean);

  const lines = text.split(/\r?\n/);
  const messages = [];
  let current = null;

  function flush() {
    if (!current) return;

    const body = current.bodyLines.join('\n').trim();
    const speaker = current.speaker ?? null;
    const role =
      speaker === null
        ? 'unknown'
        : normalizedSelf.includes(speaker.trim().toLowerCase())
          ? 'self'
          : 'other';

    messages.push({
      index: messages.length,
      speaker,
      role,
      time: current.time ?? null,
      text: body,
      raw: current.rawLines.join('\n'),
    });

    current = null;
  }

  for (const line of lines) {
    const info = parseSpeakerLine(line);

    if (info) {
      flush();
      current = {
        speaker: info.speaker,
        time: info.time,
        bodyLines: info.body ? [info.body] : [],
        rawLines: [line],
      };
      continue;
    }

    // 空行视为消息之间的分隔，不加入正文
    if (line.trim() === '') {
      continue;
    }

    if (current) {
      current.bodyLines.push(line);
      current.rawLines.push(line);
    } else {
      // 没有发言人前缀的纯文本行，单独作为 unknown 消息保留
      current = {
        speaker: null,
        time: null,
        bodyLines: [line],
        rawLines: [line],
      };
    }
  }

  flush();
  return messages;
}
