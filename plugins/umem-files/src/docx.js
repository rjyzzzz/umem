import { normalizeText } from './normalize.js';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const DOCUMENT_PART = 'word/document.xml';
const DEFAULT_MAX_PART_BYTES = 8 * 1024 * 1024;
const MAX_XML_DEPTH = 512;
const XML_NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;

function docxError(code, message, cause) {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.code = code;
  return error;
}

function invalidXml(message) {
  return docxError('DOCX_XML_INVALID', message);
}

function decodeCodePoint(raw, digits, radix) {
  if (!/^[0-9A-Fa-f]+$/.test(digits)) {
    throw invalidXml(`docx XML contains an invalid entity reference: &${raw};`);
  }
  const codePoint = Number.parseInt(digits, radix);
  if (
    !Number.isInteger(codePoint)
    || codePoint <= 0
    || codePoint > 0x10ffff
    || (codePoint >= 0xd800 && codePoint <= 0xdfff)
    || codePoint === 0xfffe
    || codePoint === 0xffff
  ) {
    throw invalidXml(`docx XML contains an invalid character reference: &${raw};`);
  }
  return String.fromCodePoint(codePoint);
}

/**
 * Decode only XML's predefined entities and numeric character references.
 * Unknown named entities fail closed; the parser never resolves a DTD or an
 * external entity.
 */
function decodeEntities(value) {
  let result = '';
  let cursor = 0;
  while (cursor < value.length) {
    const ampersand = value.indexOf('&', cursor);
    if (ampersand === -1) {
      result += value.slice(cursor);
      break;
    }
    result += value.slice(cursor, ampersand);
    const semicolon = value.indexOf(';', ampersand + 1);
    if (semicolon === -1) {
      throw invalidXml('docx XML contains an unterminated entity reference');
    }
    const raw = value.slice(ampersand + 1, semicolon);
    let decoded;
    if (raw === 'amp') decoded = '&';
    else if (raw === 'lt') decoded = '<';
    else if (raw === 'gt') decoded = '>';
    else if (raw === 'quot') decoded = '"';
    else if (raw === 'apos') decoded = "'";
    else if (raw.startsWith('#x') || raw.startsWith('#X')) {
      decoded = decodeCodePoint(raw, raw.slice(2), 16);
    } else if (raw.startsWith('#')) {
      decoded = decodeCodePoint(raw, raw.slice(1), 10);
    } else {
      throw invalidXml(`docx XML contains an unsupported entity reference: &${raw};`);
    }
    result += decoded;
    cursor = semicolon + 1;
  }
  return result;
}

function findTagEnd(xml, start) {
  let quote = null;
  for (let index = start; index < xml.length; index += 1) {
    const char = xml[index];
    if (quote !== null) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '>') return index;
  }
  throw invalidXml('docx XML contains an unterminated tag');
}

function parseAttributes(body, cursor) {
  let offset = cursor;
  const attributes = Object.create(null);
  while (offset < body.length) {
    while (offset < body.length && /\s/.test(body[offset])) offset += 1;
    if (offset >= body.length) break;

    const nameMatch = /^[A-Za-z_][A-Za-z0-9_.:-]*/.exec(body.slice(offset));
    if (!nameMatch) {
      throw invalidXml('docx XML contains a malformed attribute name');
    }
    const name = nameMatch[0];
    offset += name.length;
    while (offset < body.length && /\s/.test(body[offset])) offset += 1;
    if (body[offset] !== '=') {
      throw invalidXml(`docx XML attribute ${name} has no value`);
    }
    offset += 1;
    while (offset < body.length && /\s/.test(body[offset])) offset += 1;
    const quote = body[offset];
    if (quote !== '"' && quote !== "'") {
      throw invalidXml(`docx XML attribute ${name} is not quoted`);
    }
    const end = body.indexOf(quote, offset + 1);
    if (end === -1) {
      throw invalidXml(`docx XML attribute ${name} is unterminated`);
    }
    attributes[name] = decodeEntities(body.slice(offset + 1, end));
    offset = end + 1;
  }
  return attributes;
}

function parseStartTag(raw) {
  let body = raw;
  let selfClosing = false;
  const closingSlash = /\/\s*$/.exec(body);
  if (closingSlash) {
    selfClosing = true;
    body = body.slice(0, closingSlash.index);
  }
  const nameMatch = /^\s*([A-Za-z_][A-Za-z0-9_.:-]*)/.exec(body);
  if (!nameMatch) throw invalidXml('docx XML contains a malformed start tag');
  const name = nameMatch[1];
  const attributes = parseAttributes(body, nameMatch[0].length);
  return { name, attributes, selfClosing };
}

/**
 * Build a small, non-executing XML tree. This is deliberately not a general
 * XML implementation: it validates balanced tags and quoted attributes, rejects
 * DTD/DOCTYPE declarations, ignores processing instructions and comments, and
 * keeps only text and element nodes needed for DOCX extraction. Nothing in the
 * document can cause script execution, entity expansion, or an external fetch.
 */
function parseXmlTree(xml) {
  if (typeof xml !== 'string') throw new TypeError('docx XML must be a string');
  let source = xml;
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  if (source.trim() === '') throw invalidXml('docx XML is empty');

  const root = { type: 'root', name: '#root', children: [] };
  const stack = [root];
  let rootElement = null;
  let cursor = 0;

  function appendText(raw, decode) {
    if (raw.length === 0) return;
    const value = decode ? decodeEntities(raw) : raw;
    if (value.length === 0) return;
    const parent = stack[stack.length - 1];
    if (parent === root) {
      if (value.trim().length > 0) {
        throw invalidXml('docx XML contains text outside the root element');
      }
      return;
    }
    parent.children.push({ type: 'text', value });
  }

  while (cursor < source.length) {
    const tagStart = source.indexOf('<', cursor);
    if (tagStart === -1) {
      appendText(source.slice(cursor), true);
      cursor = source.length;
      break;
    }
    if (tagStart > cursor) appendText(source.slice(cursor, tagStart), true);

    if (source.startsWith('<!--', tagStart)) {
      const end = source.indexOf('-->', tagStart + 4);
      if (end === -1) throw invalidXml('docx XML contains an unterminated comment');
      cursor = end + 3;
      continue;
    }

    if (source.startsWith('<![CDATA[', tagStart)) {
      const end = source.indexOf(']]>', tagStart + 9);
      if (end === -1) throw invalidXml('docx XML contains an unterminated CDATA section');
      appendText(source.slice(tagStart + 9, end), false);
      cursor = end + 3;
      continue;
    }

    if (source.startsWith('<?', tagStart)) {
      const end = source.indexOf('?>', tagStart + 2);
      if (end === -1) throw invalidXml('docx XML contains an unterminated processing instruction');
      cursor = end + 2;
      continue;
    }

    if (source.startsWith('<!', tagStart)) {
      throw invalidXml('docx XML declarations (DOCTYPE/ENTITY) are not supported');
    }

    if (source.startsWith('</', tagStart)) {
      const end = findTagEnd(source, tagStart + 2);
      const name = source.slice(tagStart + 2, end).trim();
      if (!XML_NAME.test(name)) throw invalidXml('docx XML contains a malformed end tag');
      if (stack.length === 1) throw invalidXml(`docx XML closes unopened element: ${name}`);
      const current = stack.pop();
      if (current.name !== name) {
        throw invalidXml(`docx XML closes ${current.name} with ${name}`);
      }
      cursor = end + 1;
      continue;
    }

    const end = findTagEnd(source, tagStart + 1);
    const { name, attributes, selfClosing } = parseStartTag(source.slice(tagStart + 1, end));
    const parent = stack[stack.length - 1];
    if (parent === root && rootElement !== null) {
      throw invalidXml('docx XML has more than one root element');
    }
    const node = { type: 'element', name, attributes, children: [] };
    parent.children.push(node);
    if (parent === root) rootElement = node;
    if (!selfClosing) {
      stack.push(node);
      if (stack.length - 1 > MAX_XML_DEPTH) {
        throw invalidXml('docx XML nesting is too deep');
      }
    }
    cursor = end + 1;
  }

  if (stack.length !== 1) {
    throw invalidXml(`docx XML has an unclosed element: ${stack[stack.length - 1].name}`);
  }
  if (rootElement === null) throw invalidXml('docx XML has no root element');
  return rootElement;
}

function childElement(element, name) {
  return element.children.find((child) => child.type === 'element' && child.name === name) ?? null;
}

function collectTextNode(node) {
  if (node.type === 'text') return node.value;
  if (node.type !== 'element') return '';
  let text = '';
  for (const child of node.children) text += collectTextNode(child);
  return text;
}

/**
 * Collect visible Word text only: w:t contents, tabs, and line breaks. Field
 * instructions (w:instrText), deleted text, drawings, and all attributes other
 * than w:pStyle are ignored.
 */
function collectParagraphText(paragraph) {
  let text = '';
  const walk = (node) => {
    if (node.type === 'text') return;
    if (node.type !== 'element') return;
    if (node.name === 'w:t') {
      text += collectTextNode(node);
      return;
    }
    if (node.name === 'w:tab') {
      text += '\t';
      return;
    }
    if (node.name === 'w:br' || node.name === 'w:cr') {
      text += '\n';
      return;
    }
    for (const child of node.children) walk(child);
  };
  walk(paragraph);
  return text;
}

function isHeading(paragraph) {
  const properties = childElement(paragraph, 'w:pPr');
  if (!properties) return false;
  const style = childElement(properties, 'w:pStyle');
  if (!style) return false;
  const value = style.attributes['w:val'];
  return typeof value === 'string' && /^(?:heading|title)\s*\d*$/i.test(value.trim());
}

function collectRows(node, rows) {
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    if (child.name === 'w:tr') {
      rows.push(child);
      continue;
    }
    if (child.name === 'w:tbl') continue;
    collectRows(child, rows);
  }
}

function collectCells(node, cells) {
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    if (child.name === 'w:tc') {
      cells.push(child);
      continue;
    }
    if (child.name === 'w:tbl') continue;
    collectCells(child, cells);
  }
}

function collectCellText(cell) {
  const pieces = [];
  const walk = (node) => {
    for (const child of node.children) {
      if (child.type !== 'element') continue;
      if (child.name === 'w:tbl') continue;
      if (child.name === 'w:p') {
        const text = normalizeText(collectParagraphText(child)).trim();
        if (text.length > 0) pieces.push(text);
        continue;
      }
      walk(child);
    }
  };
  walk(cell);
  return pieces.join(' ');
}

function extractTableBlocks(table, context, blocks) {
  const tableIndex = context.tableCount + 1;
  context.tableCount = tableIndex;
  const rows = [];
  collectRows(table, rows);
  for (const [rowOffset, row] of rows.entries()) {
    const rowIndex = rowOffset + 1;
    const cells = [];
    collectCells(row, cells);
    const cellTexts = cells.map((cell) => collectCellText(cell));
    const text = normalizeText(cellTexts.join('\t'));
    if (text.trim().length === 0) continue;
    context.tableRowCount += 1;
    blocks.push({
      ordinal: blocks.length,
      blockType: 'table-row',
      text,
      locator: {
        part: DOCUMENT_PART,
        table: tableIndex,
        row: rowIndex,
        cells: cells.map((_, cellOffset) => cellOffset + 1),
      },
    });
  }
}

function appendParagraph(paragraph, context, blocks) {
  context.paragraphCount += 1;
  const paragraphIndex = context.paragraphCount;
  const text = normalizeText(collectParagraphText(paragraph));
  if (text.trim().length === 0) return;
  blocks.push({
    ordinal: blocks.length,
    blockType: isHeading(paragraph) ? 'heading' : 'paragraph',
    text,
    locator: { part: DOCUMENT_PART, paragraph: paragraphIndex },
  });
}

function walkBlocks(node, context, blocks) {
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    if (child.name === 'w:tbl') {
      extractTableBlocks(child, context, blocks);
      continue;
    }
    if (child.name === 'w:p') {
      appendParagraph(child, context, blocks);
      continue;
    }
    walkBlocks(child, context, blocks);
  }
}

/**
 * Extract a minimal, safe block view from `word/document.xml`.
 *
 * The function is pure and synchronous. It returns ordered blocks:
 * - `heading`/`paragraph` for each visible body `w:p`, with locator
 *   `{ part: 'word/document.xml', paragraph: n }` (1-based);
 * - `table-row` for each non-empty `w:tr` in a simple `w:tbl`, with locator
 *   `{ part, table: n, row: n, cells: [1, 2, ...] }` and cell text separated by
 *   a tab. Paragraphs inside a table are represented by the row block, not as
 *   duplicate paragraph blocks.
 *
 * Only `w:t` text is read. Field instructions, external relationships, images,
 * macros, and other parts are ignored. Malformed XML, DTD/DOCTYPE declarations,
 * unknown entities, and invalid character references throw instead of producing
 * a partial result.
 */
export function extractDocxBlocks(xml) {
  const root = parseXmlTree(xml);
  const blocks = [];
  const context = {
    paragraphCount: 0,
    tableCount: 0,
    tableRowCount: 0,
  };
  walkBlocks(root, context, blocks);
  return blocks;
}

/**
 * Adapter boundary for DOCX/OOXML text extraction.
 *
 * `zip` is a caller-injected JSZip-like module exposing
 * `loadAsync(bytes) -> archive` and
 * `archive.file('word/document.xml').async('string')`. The plugin never imports,
 * installs, downloads, or resolves a ZIP dependency itself, and it reads only
 * the main document part: no macros, embedded objects, external links, or
 * relationships are followed.
 *
 * Parse is async. Missing `word/document.xml`, unreadable ZIP input, malformed
 * XML, and invalid text payloads fail explicitly; no partial artifact is
 * returned. `maxPartBytes` (default 8 MiB) bounds the decompressed UTF-8 size of
 * `word/document.xml` and fails with `DOCX_PART_TOO_LARGE`. This is a
 * decompressed-part guard, not a ZIP compression-bomb defense; deployments must
 * still apply process/memory quotas around untrusted archives.
 */
export function createDocxTextParser({
  zip,
  name = 'docx-text',
  version = '1',
  maxPartBytes = DEFAULT_MAX_PART_BYTES,
} = {}) {
  if (
    !zip
    || (typeof zip !== 'object' && typeof zip !== 'function')
    || typeof zip.loadAsync !== 'function'
  ) {
    throw new TypeError('createDocxTextParser requires a JSZip-like zip with loadAsync(bytes)');
  }
  if (!Number.isSafeInteger(maxPartBytes) || maxPartBytes <= 0) {
    throw new TypeError('createDocxTextParser maxPartBytes must be a positive integer');
  }
  const parserName = String(name).trim() || 'docx-text';
  const parserVersion = String(version).trim() || '1';

  async function parse({ bytes } = {}) {
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError('docx parse requires bytes as a Buffer or Uint8Array');
    }

    let archive;
    try {
      archive = await zip.loadAsync(bytes);
    } catch (error) {
      throw docxError('DOCX_ARCHIVE_INVALID', 'docx ZIP container could not be opened', error);
    }
    if (!archive || typeof archive.file !== 'function') {
      throw docxError('DOCX_ARCHIVE_INVALID', 'docx ZIP adapter returned no archive.file()');
    }

    let entry;
    try {
      entry = archive.file(DOCUMENT_PART);
    } catch (error) {
      throw docxError('DOCX_DOCUMENT_XML_MISSING', `docx archive has no ${DOCUMENT_PART}`, error);
    }
    if (!entry || typeof entry.async !== 'function') {
      throw docxError('DOCX_DOCUMENT_XML_MISSING', `docx archive has no ${DOCUMENT_PART}`);
    }

    let xml;
    try {
      xml = await entry.async('string');
    } catch (error) {
      throw docxError('DOCX_DOCUMENT_XML_INVALID', `docx ${DOCUMENT_PART} could not be read`, error);
    }
    if (typeof xml !== 'string') {
      throw docxError('DOCX_DOCUMENT_XML_INVALID', `docx ${DOCUMENT_PART} is not text`);
    }
    if (Buffer.byteLength(xml, 'utf8') > maxPartBytes) {
      throw docxError(
        'DOCX_PART_TOO_LARGE',
        `docx archive part ${DOCUMENT_PART} exceeds maxPartBytes`,
      );
    }

    const blocks = extractDocxBlocks(xml);
    const paragraphCount = blocks.filter(
      (block) => block.blockType === 'heading' || block.blockType === 'paragraph',
    ).length;
    const tableRowCount = blocks.filter((block) => block.blockType === 'table-row').length;
    const tableCount = new Set(
      blocks.filter((block) => block.blockType === 'table-row').map((block) => block.locator.table),
    ).size;

    return {
      parserName,
      parserVersion,
      blocks,
      diagnostics: {
        format: 'docx',
        part: DOCUMENT_PART,
        blockCount: blocks.length,
        paragraphCount,
        tableCount,
        tableRowCount,
        textFound: blocks.some((block) => block.text.length > 0),
        adapter: parserName,
      },
    };
  }

  return {
    name: parserName,
    version: parserVersion,
    mime: DOCX_MIME,
    extensions: ['.docx'],
    parse,
  };
}
