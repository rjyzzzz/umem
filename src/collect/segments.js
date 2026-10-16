/**
 * 把 OneBot v11 的 message 段数组或 CQ 字符串转成纯文本。
 *
 * 设计要点：
 * 1. 数组形式按段转换后用空格拼接，保证不丢内容且可读。
 * 2. CQ 字符串用正则替换，避免引入 XML/HTML 解析器。
 * 3. 对 CQ 参数里的标准转义（&#44;、&#91;、&#93;、&amp;）做解码，防止 at 昵称被截断。
 */

const CQ_ENTITY_MAP = {
  '&#44;': ',',
  '&#91;': '[',
  '&#93;': ']',
  '&amp;': '&',
};

function decodeCqValue(value) {
  return value.replace(/&#44;|&#91;|&#93;|&amp;/g, (m) => CQ_ENTITY_MAP[m]);
}

function cqParamsToObject(rawParams) {
  const params = Object.create(null);
  if (!rawParams || rawParams.length < 2) return params;
  // rawParams 形如 ",qq=123,name=a&#44;b"，按未转义的逗号分割
  const pairs = rawParams.slice(1).split(',');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const value = decodeCqValue(pair.slice(idx + 1));
    params[key] = value;
  }
  return params;
}

function segmentTypeToText(type, data = {}) {
  switch (type) {
    case 'text':
      return typeof data.text === 'string' ? data.text : '';
    case 'at':
      if (String(data.qq) === 'all') return '@全体成员';
      return data.qq ? `@${data.qq}` : '[@]';
    case 'image':
      return '[图片]';
    case 'face':
    case 'emoji':
      return '[表情]';
    case 'record':
      return '[语音]';
    case 'video':
      return '[视频]';
    case 'file':
      return '[文件]';
    case 'reply':
      return '[引用]';
    case 'json':
    case 'xml':
      return '[卡片]';
    default:
      return '[未知消息]';
  }
}

function cqToPlaceholder(type, params) {
  return segmentTypeToText(type, params);
}

function cqStringToText(str) {
  return str.replace(
    /\[CQ:([a-zA-Z0-9_\-]+)((?:,[^\]]*)?)\]/g,
    (_, type, rawParams) => cqToPlaceholder(type, cqParamsToObject(rawParams))
  );
}

export function segmentsToText(message) {
  if (message === undefined || message === null) return '';
  if (typeof message === 'string') {
    return cqStringToText(message);
  }
  if (Array.isArray(message)) {
    if (message.length === 0) return '';
    const parts = [];
    for (const seg of message) {
      if (!seg || typeof seg !== 'object') continue;
      const type = seg.type || 'unknown';
      const text = segmentTypeToText(type, seg.data);
      if (text !== '') parts.push(text);
    }
    return parts.join(' ');
  }
  // 防御性处理非预期输入
  return String(message);
}
