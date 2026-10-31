import { normalizeText } from './normalize.js';
import { XLSX_EXTENSION, XLSX_MIME } from './parsers.js';

const WORKBOOK_PART = 'xl/workbook.xml';
const WORKBOOK_RELS_PART = 'xl/_rels/workbook.xml.rels';
const SHARED_STRINGS_PART = 'xl/sharedStrings.xml';
const DEFAULT_MAX_PART_BYTES = 8 * 1024 * 1024;
const MAX_XML_DEPTH = 256;
const MAX_WORKSHEET_COUNT = 256;
const MAX_ROWS = 1_048_576;
const MAX_COLUMNS = 16_384;
const WORKSHEET_REL_TYPES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/worksheet',
]);
const FORBIDDEN_ELEMENTS = new Set(['script', 'iframe', 'object', 'embed']);
const XML_NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
const CELL_REFERENCE = /^([A-Za-z]{1,3})([1-9][0-9]*)$/;
const SAFE_WORKSHEET_FILE = /^[A-Za-z0-9._ -]+\.xml$/;

function xlsxError(code, message, cause) {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.code = code;
  return error;
}

function invalidXml(part, message) {
  return xlsxError('XLSX_XML_INVALID', `xlsx XML in ${part} ${message}`);
}

function unsafeXml(part, message) {
  return xlsxError('XLSX_XML_UNSAFE', `xlsx XML in ${part} ${message}`);
}

function localName(name) {
  const colon = name.indexOf(':');
  return colon === -1 ? name : name.slice(colon + 1);
}

function decodeCodePoint(raw, digits, radix) {
  if (!/^[0-9A-Fa-f]+$/.test(digits)) {
    throw xlsxError('XLSX_XML_INVALID', 'xlsx XML contains an invalid entity reference');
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
    throw xlsxError('XLSX_XML_INVALID', 'xlsx XML contains an invalid character reference');
  }
  return String.fromCodePoint(codePoint);
}

/**
 * Decode XML's five predefined entities and numeric character references only.
 * Unknown named entities fail closed, so the parser never needs a DTD, an
 * external entity resolver, or a network fetch.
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
      throw xlsxError('XLSX_XML_INVALID', 'xlsx XML contains an unterminated entity reference');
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
      throw xlsxError('XLSX_XML_INVALID', 'xlsx XML contains an unsupported entity reference');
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
  throw xlsxError('XLSX_XML_INVALID', 'xlsx XML contains an unterminated tag');
}

function parseAttributes(body, cursor) {
  let offset = cursor;
  const attributes = Object.create(null);
  while (offset < body.length) {
    while (offset < body.length && /\s/.test(body[offset])) offset += 1;
    if (offset >= body.length) break;

    const nameMatch = /^[A-Za-z_][A-Za-z0-9_.:-]*/.exec(body.slice(offset));
    if (!nameMatch) {
      throw xlsxError('XLSX_XML_INVALID', 'xlsx XML contains a malformed attribute name');
    }
    const name = nameMatch[0];
    offset += name.length;
    while (offset < body.length && /\s/.test(body[offset])) offset += 1;
    if (body[offset] !== '=') {
      throw xlsxError('XLSX_XML_INVALID', `xlsx XML attribute ${name} has no value`);
    }
    offset += 1;
    while (offset < body.length && /\s/.test(body[offset])) offset += 1;
    const quote = body[offset];
    if (quote !== '"' && quote !== "'") {
      throw xlsxError('XLSX_XML_INVALID', `xlsx XML attribute ${name} is not quoted`);
    }
    const end = body.indexOf(quote, offset + 1);
    if (end === -1) {
      throw xlsxError('XLSX_XML_INVALID', `xlsx XML attribute ${name} is unterminated`);
    }
    if (Object.prototype.hasOwnProperty.call(attributes, name)) {
      throw xlsxError('XLSX_XML_INVALID', `xlsx XML attribute ${name} is duplicated`);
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
  if (!nameMatch) throw xlsxError('XLSX_XML_INVALID', 'xlsx XML contains a malformed start tag');
  const name = nameMatch[1];
  const attributes = parseAttributes(body, nameMatch[0].length);
  return { name, attributes, selfClosing };
}

/**
 * Build a small, non-executing XML tree. This is not a general XML
 * implementation and intentionally has no DTD, entity expansion, script, or
 * external-fetch support. It validates balanced tags and quoted attributes,
 * rejects `DOCTYPE`/`ENTITY` declarations and script-like elements, allows one
 * optional leading XML declaration, and ignores comments. Every other
 * processing instruction is rejected rather than interpreted.
 */
function parseXmlTree(xml, part) {
  if (typeof xml !== 'string') throw new TypeError('xlsx XML must be a string');
  let source = xml;
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  if (source.trim() === '') throw invalidXml(part, 'is empty');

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
        throw invalidXml(part, 'contains text outside the root element');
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
      if (end === -1) throw invalidXml(part, 'contains an unterminated comment');
      cursor = end + 3;
      continue;
    }

    if (source.startsWith('<![CDATA[', tagStart)) {
      const end = source.indexOf(']]>', tagStart + 9);
      if (end === -1) throw invalidXml(part, 'contains an unterminated CDATA section');
      appendText(source.slice(tagStart + 9, end), false);
      cursor = end + 3;
      continue;
    }

    if (source.startsWith('<?', tagStart)) {
      const end = source.indexOf('?>', tagStart + 2);
      if (end === -1) throw invalidXml(part, 'contains an unterminated processing instruction');
      const declaration = source.slice(tagStart + 2, end);
      if (tagStart !== 0 || !/^xml(?:\s|$)/i.test(declaration)) {
        throw unsafeXml(part, 'contains an unsupported processing instruction');
      }
      cursor = end + 2;
      continue;
    }

    if (source.startsWith('<!', tagStart)) {
      throw unsafeXml(part, 'contains a DOCTYPE/ENTITY declaration, which is not supported');
    }

    if (source.startsWith('</', tagStart)) {
      const end = findTagEnd(source, tagStart + 2);
      const name = source.slice(tagStart + 2, end).trim();
      if (!XML_NAME.test(name)) throw invalidXml(part, 'contains a malformed end tag');
      if (stack.length === 1) throw invalidXml(part, 'closes an unopened element');
      const current = stack.pop();
      if (current.name !== name) {
        throw invalidXml(part, 'contains mismatched start and end tags');
      }
      cursor = end + 1;
      continue;
    }

    const end = findTagEnd(source, tagStart + 1);
    const { name, attributes, selfClosing } = parseStartTag(source.slice(tagStart + 1, end));
    const tagName = localName(name).toLowerCase();
    if (FORBIDDEN_ELEMENTS.has(tagName)) {
      throw unsafeXml(part, `contains a forbidden <${tagName}> element`);
    }
    const parent = stack[stack.length - 1];
    if (parent === root && rootElement !== null) {
      throw invalidXml(part, 'has more than one root element');
    }
    const node = { type: 'element', name, attributes, children: [] };
    parent.children.push(node);
    if (parent === root) rootElement = node;
    if (!selfClosing) {
      stack.push(node);
      if (stack.length - 1 > MAX_XML_DEPTH) {
        throw invalidXml(part, 'nesting is too deep');
      }
    }
    cursor = end + 1;
  }

  if (stack.length !== 1) throw invalidXml(part, 'has an unclosed element');
  if (rootElement === null) throw invalidXml(part, 'has no root element');
  return rootElement;
}

function attribute(element, name) {
  if (Object.prototype.hasOwnProperty.call(element.attributes, name)) {
    return element.attributes[name];
  }
  for (const key of Object.keys(element.attributes)) {
    if (localName(key) === name) return element.attributes[key];
  }
  return undefined;
}

function isElement(node, name) {
  return node.type === 'element' && localName(node.name) === name;
}

function childElement(element, name) {
  return element.children.find((child) => isElement(child, name)) ?? null;
}

function childElements(element, name) {
  return element.children.filter((child) => isElement(child, name));
}

function textContent(node) {
  if (node.type === 'text') return node.value;
  if (node.type !== 'element') return '';
  let text = '';
  for (const child of node.children) text += textContent(child);
  return text;
}

function parseXmlPart(xml, part) {
  return parseXmlTree(xml, part);
}

function requireRoot(root, expected, part, code) {
  if (localName(root.name) !== expected) {
    throw xlsxError(code, `xlsx ${part} does not contain a <${expected}> root element`);
  }
  return root;
}

function parseWorkbook(xml) {
  const root = requireRoot(parseXmlPart(xml, WORKBOOK_PART), 'workbook', WORKBOOK_PART, 'XLSX_WORKBOOK_INVALID');
  const sheetsElement = childElement(root, 'sheets');
  if (!sheetsElement) {
    throw xlsxError('XLSX_WORKBOOK_INVALID', 'xlsx workbook has no <sheets> element');
  }

  const sheets = [];
  for (const sheet of childElements(sheetsElement, 'sheet')) {
    const name = attribute(sheet, 'name');
    const relationshipId = attribute(sheet, 'id');
    if (typeof name !== 'string' || name.length === 0) {
      throw xlsxError('XLSX_WORKBOOK_INVALID', 'xlsx workbook contains a sheet without a name');
    }
    if (typeof relationshipId !== 'string' || relationshipId.length === 0) {
      throw xlsxError('XLSX_WORKBOOK_INVALID', 'xlsx workbook contains a sheet without a relationship id');
    }
    sheets.push({
      name,
      relationshipId,
      state: typeof attribute(sheet, 'state') === 'string' ? attribute(sheet, 'state') : 'visible',
    });
  }

  if (sheets.length === 0) {
    throw xlsxError('XLSX_WORKBOOK_INVALID', 'xlsx workbook contains no sheets');
  }
  if (sheets.length > MAX_WORKSHEET_COUNT) {
    throw xlsxError('XLSX_WORKBOOK_INVALID', `xlsx workbook contains more than ${MAX_WORKSHEET_COUNT} sheets`);
  }
  return sheets;
}

function parseRelationships(xml) {
  const root = requireRoot(
    parseXmlPart(xml, WORKBOOK_RELS_PART),
    'Relationships',
    WORKBOOK_RELS_PART,
    'XLSX_WORKBOOK_RELS_INVALID',
  );
  const relationships = new Map();
  for (const relationship of childElements(root, 'Relationship')) {
    const id = attribute(relationship, 'Id');
    const target = attribute(relationship, 'Target');
    const type = attribute(relationship, 'Type');
    const targetMode = attribute(relationship, 'TargetMode');
    if (typeof id !== 'string' || id.length === 0) {
      throw xlsxError('XLSX_WORKBOOK_RELS_INVALID', 'xlsx workbook relationships contain an entry without an id');
    }
    if (relationships.has(id)) {
      throw xlsxError('XLSX_WORKBOOK_RELS_INVALID', `xlsx workbook relationships contain a duplicate id: ${id}`);
    }
    if (typeof target !== 'string' || target.trim().length === 0) {
      throw xlsxError('XLSX_WORKBOOK_RELS_INVALID', `xlsx workbook relationship ${id} has no target`);
    }
    if (targetMode !== undefined) {
      const mode = String(targetMode).toLowerCase();
      if (mode === 'external') {
        throw xlsxError('XLSX_RELATIONSHIP_EXTERNAL', `xlsx workbook relationship ${id} is external`);
      }
      if (mode !== 'internal') {
        throw xlsxError('XLSX_WORKBOOK_RELS_INVALID', `xlsx workbook relationship ${id} has an unknown target mode`);
      }
    }
    relationships.set(id, {
      id,
      target,
      type: typeof type === 'string' ? type : '',
    });
  }
  return relationships;
}

function resolveWorksheetPart(relationship) {
  const value = relationship.target.trim();
  if (
    value.length === 0
    || /[\u0000-\u001f\\%?#]/.test(value)
    || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)
    || value.startsWith('//')
  ) {
    throw xlsxError(
      'XLSX_SHEET_PATH_INVALID',
      `xlsx worksheet relationship ${relationship.id} has an unsafe target`,
    );
  }

  let parts;
  if (value.startsWith('/') || value.startsWith('xl/')) {
    if (value.startsWith('//')) {
      throw xlsxError(
        'XLSX_SHEET_PATH_INVALID',
        `xlsx worksheet relationship ${relationship.id} has an unsafe target`,
      );
    }
    parts = value.replace(/^\/+/, '').split('/');
  } else {
    parts = ['xl', ...value.split('/')];
  }

  if (
    parts.length !== 3
    || parts[0] !== 'xl'
    || parts[1] !== 'worksheets'
    || parts[2] === ''
    || parts[2] === '.'
    || parts[2] === '..'
    || !SAFE_WORKSHEET_FILE.test(parts[2])
  ) {
    throw xlsxError(
      'XLSX_SHEET_PATH_INVALID',
      `xlsx worksheet relationship ${relationship.id} points outside xl/worksheets`,
    );
  }
  return `xl/worksheets/${parts[2]}`;
}

function collectStringText(node) {
  let text = '';
  const walk = (current) => {
    if (current.type === 'text') return;
    if (current.type !== 'element') return;
    const name = localName(current.name);
    if (name === 'rPh' || name === 'phoneticPr') return;
    if (name === 't') {
      text += textContent(current);
      return;
    }
    for (const child of current.children) walk(child);
  };
  walk(node);
  return text;
}

function parseSharedStrings(xml) {
  const root = requireRoot(
    parseXmlPart(xml, SHARED_STRINGS_PART),
    'sst',
    SHARED_STRINGS_PART,
    'XLSX_SHARED_STRINGS_INVALID',
  );
  return childElements(root, 'si').map((item) => normalizeText(collectStringText(item)));
}

function columnNumber(letters) {
  let value = 0;
  for (const char of letters.toUpperCase()) {
    value = value * 26 + (char.charCodeAt(0) - 64);
  }
  if (value < 1 || value > MAX_COLUMNS) {
    throw xlsxError('XLSX_CELL_REFERENCE_INVALID', 'xlsx worksheet contains a cell column outside Excel limits');
  }
  return value;
}

function columnLetters(value) {
  let number = value;
  let letters = '';
  while (number > 0) {
    const remainder = (number - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    number = Math.floor((number - 1) / 26);
  }
  return letters;
}

function cellReference(reference) {
  const match = CELL_REFERENCE.exec(reference);
  if (!match) {
    throw xlsxError('XLSX_CELL_REFERENCE_INVALID', 'xlsx worksheet contains an invalid cell address');
  }
  const row = Number(match[2]);
  if (!Number.isSafeInteger(row) || row < 1 || row > MAX_ROWS) {
    throw xlsxError('XLSX_CELL_REFERENCE_INVALID', 'xlsx worksheet contains a cell row outside Excel limits');
  }
  return { column: columnNumber(match[1]), row };
}

function sharedStringValue(raw, address, sharedStrings, sharedStringsAvailable) {
  const indexText = raw.trim();
  if (indexText === '') return '';
  if (!/^\d+$/.test(indexText)) {
    throw xlsxError('XLSX_SHARED_STRING_INVALID', `xlsx cell ${address} has an invalid shared-string index`);
  }
  if (!sharedStringsAvailable) {
    throw xlsxError('XLSX_SHARED_STRINGS_MISSING', 'xlsx workbook references shared strings but has no sharedStrings part');
  }
  const index = Number(indexText);
  if (!Number.isSafeInteger(index) || index < 0 || index >= sharedStrings.length) {
    throw xlsxError('XLSX_SHARED_STRING_INVALID', `xlsx cell ${address} references a missing shared string`);
  }
  return sharedStrings[index];
}

/**
 * Resolve one `<c>` cell to plain display text without evaluating anything.
 * Formula cells use the cached `<v>` value when one exists; otherwise the
 * formula is preserved as inert text (`[formula] SUM(A1:A2)`). Error cells and unknown
 * cell types degrade to their cached text instead of failing the whole sheet.
 */
function readCell(cell, address, sharedStrings, sharedStringsAvailable) {
  const type = attribute(cell, 't');
  const normalizedType = typeof type === 'string' ? type.trim() : '';
  const valueElement = childElement(cell, 'v');
  const formulaElement = childElement(cell, 'f');
  const rawValue = valueElement ? textContent(valueElement) : '';
  const trimmedValue = rawValue.trim();
  const formulaText = formulaElement
    ? normalizeText(textContent(formulaElement)).trim()
    : '';
  const formulaValue = formulaText === '' ? '' : `[formula] ${formulaText}`;
  const withFormulaFallback = (value, cellType) => (
    value.length === 0 && formulaValue !== ''
      ? { value: formulaValue, type: cellType }
      : { value, type: cellType }
  );

  if (normalizedType === 'inlineStr') {
    const inline = childElement(cell, 'is');
    const value = inline ? normalizeText(collectStringText(inline)) : '';
    return withFormulaFallback(value, 'inlineStr');
  }
  if (normalizedType === 's') {
    return withFormulaFallback(
      normalizeText(sharedStringValue(rawValue, address, sharedStrings, sharedStringsAvailable)),
      's',
    );
  }
  if (normalizedType === 'b') {
    if (trimmedValue === '1') return { value: 'TRUE', type: 'b' };
    if (trimmedValue === '0') return { value: 'FALSE', type: 'b' };
    return withFormulaFallback(normalizeText(trimmedValue), 'b');
  }
  if (normalizedType === 'e') {
    return withFormulaFallback(normalizeText(trimmedValue), 'e');
  }
  if (normalizedType === 'str') {
    return withFormulaFallback(normalizeText(rawValue), 'str');
  }
  if (normalizedType === '' || normalizedType === 'n') {
    if (trimmedValue !== '') return { value: normalizeText(trimmedValue), type: 'n' };
    return withFormulaFallback('', 'n');
  }

  // Unknown types (for example `d`) stay inert. The cached text is retained
  // verbatim, and a formula with no cached value is shown as text.
  if (trimmedValue !== '') return { value: normalizeText(rawValue), type: normalizedType };
  return withFormulaFallback('', normalizedType);
}

function extractSheetRows(xml, sheet, sheetIndex, sharedStrings, sharedStringsAvailable) {
  const part = sheet.part;
  const root = requireRoot(
    parseXmlPart(xml, part),
    'worksheet',
    part,
    'XLSX_WORKSHEET_INVALID',
  );
  const sheetData = childElement(root, 'sheetData');
  if (!sheetData) return { blocks: [], rowCount: 0, cellCount: 0 };

  const blocks = [];
  let previousRow = 0;
  let rowCount = 0;
  let cellCount = 0;

  for (const row of childElements(sheetData, 'row')) {
    const rowAttribute = attribute(row, 'r');
    let expectedRow = null;
    if (rowAttribute !== undefined) {
      const value = String(rowAttribute).trim();
      if (!/^[1-9][0-9]*$/.test(value)) {
        throw xlsxError('XLSX_CELL_REFERENCE_INVALID', 'xlsx worksheet contains an invalid row number');
      }
      expectedRow = Number(value);
      if (!Number.isSafeInteger(expectedRow) || expectedRow > MAX_ROWS) {
        throw xlsxError('XLSX_CELL_REFERENCE_INVALID', 'xlsx worksheet contains a row outside Excel limits');
      }
    }

    const cells = [];
    const seen = new Set();
    let previousColumn = 0;
    for (const cell of childElements(row, 'c')) {
      const reference = attribute(cell, 'r');
      let column;
      let cellRow = expectedRow;
      if (reference !== undefined) {
        const parsed = cellReference(String(reference).trim());
        column = parsed.column;
        cellRow = parsed.row;
        if (expectedRow === null) expectedRow = cellRow;
        if (cellRow !== expectedRow) {
          throw xlsxError('XLSX_CELL_REFERENCE_INVALID', 'xlsx worksheet contains a cell outside its row');
        }
      } else {
        column = previousColumn + 1;
        if (column > MAX_COLUMNS) {
          throw xlsxError('XLSX_CELL_REFERENCE_INVALID', 'xlsx worksheet contains too many columns');
        }
      }
      if (column <= previousColumn && reference === undefined) {
        throw xlsxError('XLSX_CELL_REFERENCE_INVALID', 'xlsx worksheet contains an invalid cell order');
      }
      previousColumn = column;
      const rowNumber = cellRow ?? expectedRow ?? previousRow + 1;
      const address = `${columnLetters(column)}${rowNumber}`;
      if (seen.has(address)) {
        throw xlsxError('XLSX_CELL_REFERENCE_INVALID', `xlsx worksheet contains a duplicate cell: ${address}`);
      }
      seen.add(address);
      cells.push({
        address,
        column,
        value: readCell(cell, address, sharedStrings, sharedStringsAvailable).value,
      });
    }

    const rowNumber = expectedRow ?? previousRow + 1;
    if (!Number.isSafeInteger(rowNumber) || rowNumber < 1 || rowNumber > MAX_ROWS) {
      throw xlsxError('XLSX_CELL_REFERENCE_INVALID', 'xlsx worksheet contains a row outside Excel limits');
    }
    if (rowNumber <= previousRow) {
      throw xlsxError(
        'XLSX_CELL_REFERENCE_INVALID',
        'xlsx worksheet rows must be unique and strictly increasing',
      );
    }
    previousRow = rowNumber;
    if (cells.length === 0) continue;

    // Explicit cell references may arrive out of source order, but the row text
    // and the locator must present the same left-to-right column order.
    cells.sort((left, right) => left.column - right.column);
    const populated = cells.filter((cell) => cell.value.trim().length > 0);
    if (populated.length === 0) continue;

    const firstColumn = Math.min(...populated.map((cell) => cell.column));
    const lastColumn = Math.max(...populated.map((cell) => cell.column));
    const values = new Map(cells.map((cell) => [cell.column, cell.value]));
    const rowValues = [];
    for (let column = firstColumn; column <= lastColumn; column += 1) {
      rowValues.push(values.get(column) ?? '');
    }
    const text = normalizeText(rowValues.join('\t'));
    if (text.length === 0) continue;

    rowCount += 1;
    cellCount += populated.length;
    blocks.push({
      ordinal: blocks.length,
      blockType: 'table-row',
      kind: 'table-row',
      text,
      locator: {
        part,
        sheet: sheet.name,
        sheetIndex,
        row: rowNumber,
        range: `${columnLetters(firstColumn)}${rowNumber}:${columnLetters(lastColumn)}${rowNumber}`,
        cells: populated.map((cell) => cell.address),
      },
    });
  }

  return { blocks, rowCount, cellCount };
}

async function readPart(archive, part, { maxPartBytes, optional = false, missingCode }) {
  let entry;
  try {
    entry = archive.file(part);
  } catch (error) {
    throw xlsxError('XLSX_PART_READ_FAILED', `xlsx archive part ${part} could not be accessed`, error);
  }
  if (!entry || typeof entry.async !== 'function') {
    if (optional) return null;
    throw xlsxError(missingCode, `xlsx archive has no ${part}`);
  }

  let xml;
  try {
    xml = await entry.async('string');
  } catch (error) {
    throw xlsxError('XLSX_PART_READ_FAILED', `xlsx archive part ${part} could not be read`, error);
  }
  if (typeof xml !== 'string') {
    throw xlsxError('XLSX_PART_NOT_TEXT', `xlsx archive part ${part} is not text`);
  }
  if (Buffer.byteLength(xml, 'utf8') > maxPartBytes) {
    throw xlsxError('XLSX_PART_TOO_LARGE', `xlsx archive part ${part} exceeds maxPartBytes`);
  }
  return xml;
}

/**
 * Adapter boundary for XLSX/OOXML spreadsheet extraction.
 *
 * `zip` is a caller-injected JSZip-like module exposing
 * `loadAsync(bytes) -> archive` and `archive.file(part).async('string')`. The
 * plugin never imports, installs, downloads, or resolves a ZIP dependency.
 *
 * Only these parts are read, in this order:
 *   xl/workbook.xml
 *   xl/_rels/workbook.xml.rels
 *   xl/sharedStrings.xml (optional)
 *   xl/worksheets/<sheet>.xml (only targets reached through a worksheet rel)
 *
 * Styles, themes, drawings, macros, external links, and all other parts are
 * ignored. Workbook relationship targets and worksheet paths must resolve to a
 * direct child of `xl/worksheets`; path traversal, encoded paths, URLs, UNC
 * paths, and non-`xl/` parts are rejected. External relationships, DTD/DOCTYPE
 * declarations, unknown entities, and script-like elements fail closed before
 * any block is returned.
 *
 * The function is async (injected ZIP APIs are async) and returns one
 * `table-row` block per non-empty row. Cell values are separated by tabs and
 * empty cells between populated cells are preserved as empty fields. No formula
 * is executed: a cached value is used when present, otherwise the formula is
 * retained as a clearly marked inert `[formula] ...` string.
 */
export function createXlsxTextParser({
  zip,
  name = 'xlsx-text',
  version = '1',
  maxPartBytes = DEFAULT_MAX_PART_BYTES,
} = {}) {
  if (
    !zip
    || (typeof zip !== 'object' && typeof zip !== 'function')
    || typeof zip.loadAsync !== 'function'
  ) {
    throw new TypeError('createXlsxTextParser requires a JSZip-like zip with loadAsync(bytes)');
  }
  if (!Number.isSafeInteger(maxPartBytes) || maxPartBytes <= 0) {
    throw new TypeError('createXlsxTextParser maxPartBytes must be a positive integer');
  }
  const parserName = String(name).trim() || 'xlsx-text';
  const parserVersion = String(version).trim() || '1';

  async function parse({ bytes } = {}) {
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError('xlsx parse requires bytes as a Buffer or Uint8Array');
    }

    let archive;
    try {
      archive = await zip.loadAsync(bytes);
    } catch (error) {
      throw xlsxError('XLSX_ARCHIVE_INVALID', 'xlsx ZIP container could not be opened', error);
    }
    if (!archive || typeof archive.file !== 'function') {
      throw xlsxError('XLSX_ARCHIVE_INVALID', 'xlsx ZIP adapter returned no archive.file()');
    }

    const workbookXml = await readPart(archive, WORKBOOK_PART, {
      maxPartBytes,
      missingCode: 'XLSX_WORKBOOK_MISSING',
    });
    const relationshipsXml = await readPart(archive, WORKBOOK_RELS_PART, {
      maxPartBytes,
      missingCode: 'XLSX_WORKBOOK_RELS_MISSING',
    });

    const sheets = parseWorkbook(workbookXml);
    const relationships = parseRelationships(relationshipsXml);
    const sheetPlans = sheets.map((sheet, index) => {
      const relationship = relationships.get(sheet.relationshipId);
      if (!relationship) {
        throw xlsxError(
          'XLSX_RELATIONSHIP_MISSING',
          `xlsx workbook sheet ${index + 1} references a missing relationship`,
        );
      }
      if (!WORKSHEET_REL_TYPES.has(relationship.type)) {
        throw xlsxError(
          'XLSX_RELATIONSHIP_UNSUPPORTED',
          `xlsx workbook sheet ${index + 1} does not use a worksheet relationship`,
        );
      }
      return { ...sheet, part: resolveWorksheetPart(relationship) };
    });

    const sharedStringsXml = await readPart(archive, SHARED_STRINGS_PART, {
      maxPartBytes,
      optional: true,
    });
    const sharedStringsAvailable = sharedStringsXml !== null;
    const sharedStrings = sharedStringsAvailable ? parseSharedStrings(sharedStringsXml) : [];

    const blocks = [];
    let rowCount = 0;
    let cellCount = 0;
    for (const [index, sheet] of sheetPlans.entries()) {
      const sheetXml = await readPart(archive, sheet.part, {
        maxPartBytes,
        missingCode: 'XLSX_SHEET_MISSING',
      });
      const extracted = extractSheetRows(
        sheetXml,
        sheet,
        index + 1,
        sharedStrings,
        sharedStringsAvailable,
      );
      for (const block of extracted.blocks) {
        blocks.push({ ...block, ordinal: blocks.length });
      }
      rowCount += extracted.rowCount;
      cellCount += extracted.cellCount;
    }

    return {
      parserName,
      parserVersion,
      blocks,
      diagnostics: {
        format: 'xlsx',
        workbookPart: WORKBOOK_PART,
        relationshipsPart: WORKBOOK_RELS_PART,
        sharedStringsPart: sharedStringsAvailable ? SHARED_STRINGS_PART : null,
        sheetCount: sheetPlans.length,
        rowCount,
        blockCount: blocks.length,
        cellCount,
        sharedStringCount: sharedStrings.length,
        textFound: blocks.some((block) => block.text.length > 0),
        adapter: parserName,
      },
    };
  }

  return {
    name: parserName,
    version: parserVersion,
    mime: XLSX_MIME,
    extensions: [XLSX_EXTENSION],
    parse,
  };
}

export { XLSX_EXTENSION, XLSX_MIME };
