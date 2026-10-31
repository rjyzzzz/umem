import { normalizeText } from './normalize.js';
import { PPTX_EXTENSION, PPTX_MIME } from './parsers.js';

const PRESENTATION_PART = 'ppt/presentation.xml';
const PRESENTATION_RELS_PART = 'ppt/_rels/presentation.xml.rels';
const SLIDES_DIR = 'ppt/slides';
const DEFAULT_MAX_PART_BYTES = 8 * 1024 * 1024;
const MAX_XML_DEPTH = 256;
const MAX_SLIDES = 2048;
const MAX_SLIDE_NUMBER = 10_000;
const SLIDE_REL_TYPES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/slide',
]);
const HYPERLINK_REL_TYPES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/hyperlink',
]);
const FORBIDDEN_ELEMENTS = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'oleobj',
  'alternatecontent',
]);
const SLIDE_REL_TARGET_DIRS = new Set([
  'slideLayouts',
  'slideMasters',
  'notesSlides',
  'notesMasters',
  'media',
  'charts',
  'embeddings',
  'diagrams',
  'ink',
  'tags',
  'comments',
]);
const ACTIVE_PRESENTATION_EXTENSIONS = new Set(['.pptm', '.potm']);
const ACTIVE_PRESENTATION_MIMES = new Set([
  'application/vnd.ms-powerpoint.presentation.macroenabled.12',
  'application/vnd.ms-powerpoint.template.macroenabled.12',
]);
const XML_NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
const SLIDE_FILE = /^slide([1-9][0-9]*)\.xml$/;

function pptxError(code, message, cause) {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.code = code;
  return error;
}

function invalidXml(part, message) {
  return pptxError('PPTX_XML_INVALID', `pptx XML in ${part} ${message}`);
}

function unsafeXml(part, message) {
  return pptxError('PPTX_XML_UNSAFE', `pptx XML in ${part} ${message}`);
}

function localName(name) {
  const colon = name.indexOf(':');
  return colon === -1 ? name : name.slice(colon + 1);
}

function decodeCodePoint(raw, digits, radix) {
  if (!/^[0-9A-Fa-f]+$/.test(digits)) {
    throw pptxError('PPTX_XML_INVALID', 'pptx XML contains an invalid entity reference');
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
    throw pptxError('PPTX_XML_INVALID', 'pptx XML contains an invalid character reference');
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
      throw pptxError('PPTX_XML_INVALID', 'pptx XML contains an unterminated entity reference');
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
      throw pptxError('PPTX_XML_INVALID', 'pptx XML contains an unsupported entity reference');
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
  throw pptxError('PPTX_XML_INVALID', 'pptx XML contains an unterminated tag');
}

function parseAttributes(body, cursor) {
  let offset = cursor;
  const attributes = Object.create(null);
  while (offset < body.length) {
    while (offset < body.length && /\s/.test(body[offset])) offset += 1;
    if (offset >= body.length) break;

    const nameMatch = /^[A-Za-z_][A-Za-z0-9_.:-]*/.exec(body.slice(offset));
    if (!nameMatch) {
      throw pptxError('PPTX_XML_INVALID', 'pptx XML contains a malformed attribute');
    }
    const name = nameMatch[0];
    offset += name.length;
    while (offset < body.length && /\s/.test(body[offset])) offset += 1;
    if (body[offset] !== '=') {
      throw pptxError('PPTX_XML_INVALID', 'pptx XML contains an attribute without a value');
    }
    offset += 1;
    while (offset < body.length && /\s/.test(body[offset])) offset += 1;
    const quote = body[offset];
    if (quote !== '"' && quote !== "'") {
      throw pptxError('PPTX_XML_INVALID', 'pptx XML contains an unquoted attribute');
    }
    const end = body.indexOf(quote, offset + 1);
    if (end === -1) {
      throw pptxError('PPTX_XML_INVALID', 'pptx XML contains an unterminated attribute');
    }
    if (Object.prototype.hasOwnProperty.call(attributes, name)) {
      throw pptxError('PPTX_XML_INVALID', 'pptx XML contains a duplicated attribute');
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
  if (!nameMatch) throw pptxError('PPTX_XML_INVALID', 'pptx XML contains a malformed start tag');
  const name = nameMatch[1];
  const attributes = parseAttributes(body, nameMatch[0].length);
  return { name, attributes, selfClosing };
}

/**
 * Build a small, non-executing XML tree. This is not a general XML
 * implementation and intentionally has no DTD, entity expansion, script, or
 * external-fetch support. It validates balanced tags and quoted attributes,
 * rejects DOCTYPE/ENTITY declarations, rejects script-like/embedded elements
 * (including OLE objects and mc:AlternateContent), allows one leading XML
 * declaration, and ignores comments. Every other processing instruction is
 * rejected rather than interpreted. Error messages contain only part names and
 * structural information, never source text.
 */
function parseXmlTree(xml, part) {
  if (typeof xml !== 'string') throw new TypeError('pptx XML must be a string');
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

function relationshipId(element) {
  if (Object.prototype.hasOwnProperty.call(element.attributes, 'r:id')) {
    return element.attributes['r:id'];
  }
  for (const key of Object.keys(element.attributes)) {
    if (key !== 'id' && localName(key) === 'id') return element.attributes[key];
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
    throw pptxError(code, `pptx ${part} does not contain a <${expected}> root element`);
  }
  return root;
}

function parsePresentation(xml) {
  const root = requireRoot(
    parseXmlPart(xml, PRESENTATION_PART),
    'presentation',
    PRESENTATION_PART,
    'PPTX_PRESENTATION_INVALID',
  );
  const list = childElement(root, 'sldIdLst');
  if (!list) {
    throw pptxError('PPTX_PRESENTATION_INVALID', 'pptx presentation has no <sldIdLst> element');
  }

  const relationshipIds = [];
  for (const slideId of childElements(list, 'sldId')) {
    const id = relationshipId(slideId);
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw pptxError(
        'PPTX_PRESENTATION_INVALID',
        'pptx presentation contains a slide without a relationship id',
      );
    }
    relationshipIds.push(id);
  }
  if (relationshipIds.length > MAX_SLIDES) {
    throw pptxError(
      'PPTX_PRESENTATION_INVALID',
      `pptx presentation contains more than ${MAX_SLIDES} slides`,
    );
  }
  return relationshipIds;
}

/**
 * Classify relationships by `TargetMode` and an exact relationship `Type`
 * whitelist. External hyperlinks are counted and ignored without reading or
 * resolving their target. Every other external relationship stays fail-closed
 * with a stable machine code and an error that never contains the target URL or
 * the relationship type URL.
 */
function parseRelationships(xml, part, { code, externalCode }) {
  const root = requireRoot(parseXmlPart(xml, part), 'Relationships', part, code);
  const relationships = new Map();
  let externalLinksIgnored = 0;
  for (const relationship of childElements(root, 'Relationship')) {
    const id = attribute(relationship, 'Id');
    const type = attribute(relationship, 'Type');
    const targetMode = attribute(relationship, 'TargetMode');

    if (typeof id !== 'string' || id.trim().length === 0) {
      throw pptxError(code, `pptx ${part} contains a relationship without an id`);
    }
    if (relationships.has(id)) {
      throw pptxError(code, `pptx ${part} contains a duplicate relationship id`);
    }
    if (typeof type !== 'string' || type.trim().length === 0) {
      throw pptxError(code, `pptx ${part} contains a relationship without a type`);
    }

    const mode = targetMode === undefined
      ? 'internal'
      : String(targetMode).trim().toLowerCase();
    if (mode !== 'internal' && mode !== 'external') {
      throw pptxError(code, `pptx ${part} contains a relationship with an unknown target mode`);
    }
    if (mode === 'external') {
      if (HYPERLINK_REL_TYPES.has(type.trim())) {
        externalLinksIgnored += 1;
        relationships.set(id, {
          id,
          type,
          external: true,
          ignored: true,
        });
        continue;
      }
      throw pptxError(
        externalCode,
        `pptx ${part} contains an external relationship that is not an allowed hyperlink`,
      );
    }

    const target = attribute(relationship, 'Target');
    if (typeof target !== 'string' || target.trim().length === 0) {
      throw pptxError(code, `pptx ${part} contains a relationship without a target`);
    }
    relationships.set(id, {
      id,
      type,
      target,
      external: false,
      ignored: false,
    });
  }
  return { relationships, externalLinksIgnored };
}

function unsafeTarget(value) {
  return value.length === 0
    || /[\u0000-\u001f\u007f\\%?#]/.test(value)
    || value.includes(':')
    || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)
    || value.startsWith('//');
}

function splitTarget(value) {
  if (value.includes('//')) throw new Error('duplicate path separator');
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.')) {
    throw new Error('empty or dot path segment');
  }
  return segments;
}

/**
 * Resolve a relationship target inside the package without touching the file
 * system. The returned path is always package-relative. `base` is the directory
 * of the source part. A leading slash makes the target package-absolute.
 */
function resolvePackagePath(target, base, { allowParent = true } = {}) {
  const value = String(target).trim();
  if (unsafeTarget(value)) throw new Error('unsafe target');

  let segments;
  if (value.startsWith('/')) {
    segments = splitTarget(value.slice(1));
    segments = [...segments];
  } else {
    segments = [...base, ...splitTarget(value)];
  }

  const resolved = [];
  for (const segment of segments) {
    if (segment === '..') {
      if (!allowParent || resolved.length <= 1) throw new Error('target escapes the package');
      resolved.pop();
      continue;
    }
    resolved.push(segment);
  }
  if (resolved.length < 2 || resolved[0] !== 'ppt') {
    throw new Error('target is outside ppt/');
  }
  return resolved.join('/');
}

function resolvePresentationTarget(relationship, index) {
  const value = String(relationship.target).trim();
  if (unsafeTarget(value)) {
    throw pptxError(
      'PPTX_SLIDE_PATH_INVALID',
      `pptx slide ${index} relationship has an unsafe target`,
    );
  }
  let segments;
  try {
    segments = splitTarget(value.startsWith('/') ? value.slice(1) : value);
  } catch {
    throw pptxError(
      'PPTX_SLIDE_PATH_INVALID',
      `pptx slide ${index} relationship target is malformed`,
    );
  }
  if (segments.includes('..')) {
    throw pptxError(
      'PPTX_SLIDE_PATH_INVALID',
      `pptx slide ${index} relationship target contains path traversal`,
    );
  }

  let parts;
  if (value.startsWith('/') || value.startsWith('ppt/')) {
    parts = segments;
  } else {
    parts = ['ppt', ...segments];
  }
  if (
    parts.length !== 3
    || parts[0] !== 'ppt'
    || parts[1] !== 'slides'
  ) {
    throw pptxError(
      'PPTX_SLIDE_PATH_INVALID',
      `pptx slide ${index} relationship points outside ppt/slides`,
    );
  }
  const match = SLIDE_FILE.exec(parts[2]);
  if (!match) {
    throw pptxError(
      'PPTX_SLIDE_PATH_INVALID',
      `pptx slide ${index} relationship does not point to a slideN.xml part`,
    );
  }
  const slideNumber = Number(match[1]);
  if (!Number.isSafeInteger(slideNumber) || slideNumber < 1 || slideNumber > MAX_SLIDE_NUMBER) {
    throw pptxError(
      'PPTX_SLIDE_NUMBER_INVALID',
      `pptx slide ${index} part number is outside 1..${MAX_SLIDE_NUMBER}`,
    );
  }
  return { part: `ppt/slides/slide${slideNumber}.xml`, slideNumber };
}

function validatePresentationTargets(relationships) {
  let index = 0;
  for (const relationship of relationships.values()) {
    index += 1;
    if (relationship.external) continue;
    const value = String(relationship.target).trim();
    if (unsafeTarget(value)) {
      throw pptxError(
        'PPTX_SLIDE_PATH_INVALID',
        `pptx presentation relationship ${index} has an unsafe target`,
      );
    }
    try {
      resolvePackagePath(value, ['ppt'], { allowParent: false });
    } catch {
      throw pptxError(
        'PPTX_SLIDE_PATH_INVALID',
        `pptx presentation relationship ${index} points outside ppt/`,
      );
    }
  }
}

function slideRelationshipsPart(slidePart) {
  const name = slidePart.slice(SLIDES_DIR.length + 1);
  return `${SLIDES_DIR}/_rels/${name}.rels`;
}

function validateSlideRelationships(xml, part) {
  const { relationships, externalLinksIgnored } = parseRelationships(xml, part, {
    code: 'PPTX_SLIDE_RELS_INVALID',
    externalCode: 'PPTX_RELATIONSHIP_EXTERNAL',
  });
  for (const relationship of relationships.values()) {
    if (relationship.external) continue;
    let resolved;
    try {
      resolved = resolvePackagePath(relationship.target, SLIDES_DIR.split('/'));
    } catch {
      throw pptxError(
        'PPTX_SLIDE_RELS_INVALID',
        `pptx ${part} contains a relationship target outside ppt/`,
      );
    }
    const directory = resolved.split('/')[1];
    if (!SLIDE_REL_TARGET_DIRS.has(directory)) {
      throw pptxError(
        'PPTX_SLIDE_RELS_INVALID',
        `pptx ${part} contains a relationship target outside supported slide resources`,
      );
    }
  }
  return externalLinksIgnored;
}

function collectParagraphText(paragraph) {
  let text = '';
  const walk = (node) => {
    if (node.type === 'text') return;
    if (node.type !== 'element') return;
    const name = localName(node.name);
    if (name === 't') {
      text += textContent(node);
      return;
    }
    if (name === 'br') {
      text += '\n';
      return;
    }
    if (name === 'tab') {
      text += '\t';
      return;
    }
    for (const child of node.children) walk(child);
  };
  walk(paragraph);
  return text;
}

function placeholderType(shape) {
  const properties = childElement(shape, 'nvSpPr');
  if (!properties) return null;
  const nonVisual = childElement(properties, 'nvPr');
  if (!nonVisual) return null;
  const placeholder = childElement(nonVisual, 'ph');
  if (!placeholder) return null;
  const type = attribute(placeholder, 'type');
  return typeof type === 'string' ? type.trim().toLowerCase() : null;
}

function extractTextShape(shape, shapeIndex, context, blocks) {
  const body = childElement(shape, 'txBody');
  if (!body) return;

  const placeholder = placeholderType(shape);
  const isTitle = placeholder === 'title' || placeholder === 'ctrtitle';
  const paragraphs = childElements(body, 'p');
  for (const [index, paragraph] of paragraphs.entries()) {
    const paragraphIndex = index + 1;
    const text = normalizeText(collectParagraphText(paragraph));
    if (text.trim().length === 0) continue;

    const kind = isTitle ? 'slide' : 'text';
    if (isTitle) context.slideBlockCount += 1;
    else context.textBlockCount += 1;
    blocks.push({
      ordinal: blocks.length,
      blockType: kind,
      kind,
      text,
      locator: {
        part: context.part,
        slide: context.slide,
        slideIndex: context.slideIndex,
        shape: shapeIndex,
        paragraph: paragraphIndex,
      },
    });
  }
}

function collectCellText(cell) {
  const pieces = [];
  const walk = (node) => {
    for (const child of node.children) {
      if (child.type !== 'element') continue;
      const name = localName(child.name);
      if (name === 'tbl') continue;
      if (name === 'p') {
        const text = normalizeText(collectParagraphText(child)).trim();
        if (text.length > 0) pieces.push(text);
        continue;
      }
      walk(child);
    }
  };
  walk(cell);
  return pieces.join('\n');
}

function extractTable(table, context, blocks) {
  const tableIndex = context.tableCount + 1;
  context.tableCount = tableIndex;
  const rows = childElements(table, 'tr');
  for (const [rowOffset, row] of rows.entries()) {
    const rowIndex = rowOffset + 1;
    const cells = childElements(row, 'tc');
    const cellTexts = cells.map((cell) => collectCellText(cell));
    const text = normalizeText(cellTexts.join('\t'));
    if (text.trim().length === 0) continue;
    context.tableRowCount += 1;
    blocks.push({
      ordinal: blocks.length,
      blockType: 'table',
      kind: 'table',
      text,
      locator: {
        part: context.part,
        slide: context.slide,
        slideIndex: context.slideIndex,
        table: tableIndex,
        row: rowIndex,
        cells: cells.map((_, cellOffset) => cellOffset + 1),
      },
    });
  }
}

function walkShapes(node, context, blocks) {
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    const name = localName(child.name);
    if (name === 'sp') {
      context.shapeCount += 1;
      extractTextShape(child, context.shapeCount, context, blocks);
      continue;
    }
    if (name === 'graphicFrame') {
      context.shapeCount += 1;
      const graphic = childElement(child, 'graphic');
      const graphicData = graphic ? childElement(graphic, 'graphicData') : null;
      const table = graphicData ? childElement(graphicData, 'tbl') : null;
      if (table) extractTable(table, context, blocks);
      continue;
    }
    if (name === 'grpSp') {
      walkShapes(child, context, blocks);
    }
  }
}

function extractSlideBlocks(xml, part, slideNumber, slideIndex) {
  const root = requireRoot(
    parseXmlPart(xml, part),
    'sld',
    part,
    'PPTX_SLIDE_INVALID',
  );
  const commonSlideData = childElement(root, 'cSld');
  if (!commonSlideData) {
    throw pptxError('PPTX_SLIDE_INVALID', `pptx ${part} has no <cSld> element`);
  }
  const shapeTree = childElement(commonSlideData, 'spTree');
  if (!shapeTree) {
    throw pptxError('PPTX_SLIDE_INVALID', `pptx ${part} has no <spTree> element`);
  }

  const blocks = [];
  const context = {
    part,
    slide: slideNumber,
    slideIndex,
    shapeCount: 0,
    tableCount: 0,
    tableRowCount: 0,
    slideBlockCount: 0,
    textBlockCount: 0,
  };
  walkShapes(shapeTree, context, blocks);
  return { blocks, context };
}

async function readPart(archive, part, { maxPartBytes, optional = false, missingCode }) {
  let entry;
  try {
    entry = archive.file(part);
  } catch (error) {
    throw pptxError('PPTX_PART_READ_FAILED', `pptx archive part ${part} could not be accessed`, error);
  }
  if (!entry || typeof entry.async !== 'function') {
    if (optional) return null;
    throw pptxError(missingCode, `pptx archive has no ${part}`);
  }

  let xml;
  try {
    xml = await entry.async('string');
  } catch (error) {
    throw pptxError('PPTX_PART_READ_FAILED', `pptx archive part ${part} could not be read`, error);
  }
  if (typeof xml !== 'string') {
    throw pptxError('PPTX_PART_NOT_TEXT', `pptx archive part ${part} is not text`);
  }
  if (Buffer.byteLength(xml, 'utf8') > maxPartBytes) {
    throw pptxError('PPTX_PART_TOO_LARGE', `pptx archive part ${part} exceeds maxPartBytes`);
  }
  return xml;
}

/**
 * Adapter boundary for PPTX/OOXML presentation text extraction.
 *
 * `zip` is a caller-injected JSZip-like module exposing
 * `loadAsync(bytes) -> archive` and `archive.file(part).async('string')`. The
 * plugin never imports, installs, downloads, or resolves a ZIP dependency.
 *
 * Only these parts are read:
 *   ppt/presentation.xml
 *   ppt/_rels/presentation.xml.rels
 *   ppt/slides/slideN.xml
 *   ppt/slides/_rels/slideN.xml.rels (optional)
 *
 * The presentation part supplies slide order and r:id references. Relationship
 * targets reached from `p:sldId` must resolve to `ppt/slides/slideN.xml`, and
 * slide parts must be unique, strictly increasing, and bounded. Other internal
 * presentation relationships (masters, themes, and so on) are validated as
 * package-internal targets and ignored. Slide-level relationships are optional;
 * they are validated as internal package targets and then ignored, so layouts,
 * masters, notes, media, and other parts are never read or followed.
 *
 * External relationships are classified by `TargetMode` plus an exact
 * relationship `Type` whitelist. An external hyperlink is ignored without
 * reading, resolving, or fetching its target; only the count is reported through
 * `diagnostics.externalLinksIgnored`, and `diagnostics.needsReview` becomes true
 * when any were ignored. Every other external relationship (image, media, layout,
 * master, notes, OLE object, package/embedded file, macro, script, or unknown
 * type) still fails closed with `PPTX_RELATIONSHIP_EXTERNAL`, and errors never
 * echo the target URL or source XML.
 *
 * XML is parsed by a small non-executing reader. DOCTYPE/ENTITY declarations,
 * unknown named entities, processing instructions other than one leading XML
 * declaration, and dangerous elements (`script`, `iframe`, `object`, `embed`,
 * `oleObj`, `mc:AlternateContent`) fail closed. No macro, script, formula,
 * embedded object, unsafe external relationship, or network fetch is executed.
 *
 * `a:t` run text is emitted in shape/paragraph order. Title placeholders become
 * `slide` blocks; other text paragraphs become `text` blocks; simple
 * `a:tbl`/`a:tr`/`a:tc` rows become one `table` block per non-empty row with
 * tab-separated cells. Empty text is skipped. Locators include the slide part
 * number (`slide`), presentation order (`slideIndex`), and shape/paragraph or
 * table/row information. The result includes diagnostics with format `pptx`,
 * part names, and block/table counts.
 */
export function createPptxTextParser({
  zip,
  name = 'pptx-text',
  version = '1',
  maxPartBytes = DEFAULT_MAX_PART_BYTES,
} = {}) {
  if (
    !zip
    || (typeof zip !== 'object' && typeof zip !== 'function')
    || typeof zip.loadAsync !== 'function'
  ) {
    throw new TypeError('createPptxTextParser requires a JSZip-like zip with loadAsync(bytes)');
  }
  if (!Number.isSafeInteger(maxPartBytes) || maxPartBytes <= 0) {
    throw new TypeError('createPptxTextParser maxPartBytes must be a positive integer');
  }
  const parserName = String(name).trim() || 'pptx-text';
  const parserVersion = String(version).trim() || '1';

  async function parse({ bytes, fileName = '', mime = PPTX_MIME } = {}) {
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError('pptx parse requires bytes as a Buffer or Uint8Array');
    }
    const extension = String(fileName).toLowerCase().match(/(\.[^./\\]+)$/)?.[1] ?? '';
    if (
      ACTIVE_PRESENTATION_EXTENSIONS.has(extension)
      || ACTIVE_PRESENTATION_MIMES.has(String(mime).toLowerCase())
    ) {
      throw pptxError(
        'PPTX_ACTIVE_CONTENT',
        'pptx parser refuses macro-enabled presentations (pptm/potm)',
      );
    }

    let archive;
    try {
      archive = await zip.loadAsync(bytes);
    } catch (error) {
      throw pptxError('PPTX_ARCHIVE_INVALID', 'pptx ZIP container could not be opened', error);
    }
    if (!archive || typeof archive.file !== 'function') {
      throw pptxError('PPTX_ARCHIVE_INVALID', 'pptx ZIP adapter returned no archive.file()');
    }

    const presentationXml = await readPart(archive, PRESENTATION_PART, {
      maxPartBytes,
      missingCode: 'PPTX_PRESENTATION_MISSING',
    });
    const relationshipsXml = await readPart(archive, PRESENTATION_RELS_PART, {
      maxPartBytes,
      missingCode: 'PPTX_PRESENTATION_RELS_MISSING',
    });

    const relationshipIds = parsePresentation(presentationXml);
    const parsedPresentationRelationships = parseRelationships(
      relationshipsXml,
      PRESENTATION_RELS_PART,
      {
        code: 'PPTX_PRESENTATION_RELS_INVALID',
        externalCode: 'PPTX_RELATIONSHIP_EXTERNAL',
      },
    );
    const relationships = parsedPresentationRelationships.relationships;
    let externalLinksIgnored = parsedPresentationRelationships.externalLinksIgnored;
    validatePresentationTargets(relationships);

    const plans = [];
    const seenParts = new Set();
    let previousSlideNumber = 0;
    for (const [index, relationshipIdValue] of relationshipIds.entries()) {
      const slideIndex = index + 1;
      const relationship = relationships.get(relationshipIdValue);
      if (!relationship) {
        throw pptxError(
          'PPTX_RELATIONSHIP_MISSING',
          `pptx slide ${slideIndex} references a missing presentation relationship`,
        );
      }
      if (!SLIDE_REL_TYPES.has(relationship.type.trim())) {
        throw pptxError(
          'PPTX_RELATIONSHIP_UNSUPPORTED',
          `pptx slide ${slideIndex} does not use a slide relationship`,
        );
      }
      const { part, slideNumber } = resolvePresentationTarget(relationship, slideIndex);
      if (seenParts.has(part)) {
        throw pptxError(
          'PPTX_SLIDE_DUPLICATE',
          `pptx presentation references the same slide part more than once (slide ${slideIndex})`,
        );
      }
      if (slideNumber <= previousSlideNumber) {
        throw pptxError(
          'PPTX_SLIDE_ORDER_INVALID',
          `pptx slide part numbers must be unique and strictly increasing (slide ${slideIndex})`,
        );
      }
      seenParts.add(part);
      previousSlideNumber = slideNumber;
      plans.push({ part, slideNumber, slideIndex });
    }

    const blocks = [];
    let tableCount = 0;
    let tableRowCount = 0;
    let slideBlockCount = 0;
    let textBlockCount = 0;

    for (const plan of plans) {
      const slideXml = await readPart(archive, plan.part, {
        maxPartBytes,
        missingCode: 'PPTX_SLIDE_MISSING',
      });
      const slideRelsXml = await readPart(archive, slideRelationshipsPart(plan.part), {
        maxPartBytes,
        optional: true,
      });
      if (slideRelsXml !== null) {
        externalLinksIgnored += validateSlideRelationships(
          slideRelsXml,
          slideRelationshipsPart(plan.part),
        );
      }

      const extracted = extractSlideBlocks(slideXml, plan.part, plan.slideNumber, plan.slideIndex);
      for (const block of extracted.blocks) {
        blocks.push({ ...block, ordinal: blocks.length });
      }
      tableCount += extracted.context.tableCount;
      tableRowCount += extracted.context.tableRowCount;
      slideBlockCount += extracted.context.slideBlockCount;
      textBlockCount += extracted.context.textBlockCount;
    }

    return {
      parserName,
      parserVersion,
      blocks,
      diagnostics: {
        format: 'pptx',
        presentationPart: PRESENTATION_PART,
        relationshipsPart: PRESENTATION_RELS_PART,
        slideCount: plans.length,
        blockCount: blocks.length,
        slideBlockCount,
        textBlockCount,
        tableCount,
        tableRowCount,
        textFound: blocks.some((block) => block.text.length > 0),
        externalLinksIgnored,
        needsReview: externalLinksIgnored > 0,
        adapter: parserName,
      },
    };
  }

  return {
    name: parserName,
    version: parserVersion,
    mime: PPTX_MIME,
    extensions: [PPTX_EXTENSION],
    parse,
  };
}

export { PPTX_EXTENSION, PPTX_MIME };
