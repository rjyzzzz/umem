/**
 * tokenize.js
 * 中文 bigram + 单字分词；日文假名同样按 bigram + 单字；英文/数字整词小写。
 * 用于把文本转成 FTS5 可索引的空格分隔 token 串。
 */

const TOKEN_RE = /[a-zA-Z0-9]+|\p{Script=Han}+|[\p{Script=Hiragana}\p{Script=Katakana}]+/gu;
const HAN_RE = /^\p{Script=Han}+$/u;
// ★ 假名也必须切 bigram：世界书的条目关键词支持多语言别名（设计稿 §4.2 的
//   ["陆八魔阿露","阿露","Aru","アル","아루"]）。原来的 TOKEN_RE 只认 Han + 英文数字，
//   「アル」整段被丢掉 → FTS 预筛永远召回不了这条目（精确匹配能过，但永远到不了那一步）。
//   实测：加这一支之前，单测「日文别名应命中」在服务端路径上失败。
const KANA_RE = /^[\p{Script=Hiragana}\p{Script=Katakana}]+$/u;

/**
 * 中文 bigram + 单字；英文/数字整词。返回空格分隔的 token 串。
 * @param {string} text
 * @returns {string}
 */
export function tokenize(text) {
  if (typeof text !== 'string') return '';

  const tokens = [];
  for (const match of text.matchAll(TOKEN_RE)) {
    const seg = match[0];

    if (HAN_RE.test(seg) || KANA_RE.test(seg)) {
      // CJK 统一表意文字 / 平假名 / 片假名：按 Unicode 码点拆分，正确处理生僻字/扩展区
      const chars = Array.from(seg);

      // 相邻 2 字 bigram，支持短词召回
      for (let i = 0; i < chars.length - 1; i++) {
        tokens.push(chars[i] + chars[i + 1]);
      }

      // 再补单字，保证单字查询也能命中
      for (const ch of chars) {
        tokens.push(ch);
      }
    } else {
      // 英文/数字：整词转小写
      tokens.push(seg.toLowerCase());
    }
  }

  return tokens.join(' ');
}

/**
 * 判断文本是否包含 CJK 汉字。
 * @param {string} text
 * @returns {boolean}
 */
export function hasCJK(text) {
  if (typeof text !== 'string') return false;
  return /\p{Script=Han}/u.test(text);
}
