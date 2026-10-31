import { extname } from 'node:path';
import { normalizeText } from './normalize.js';

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const XLSX_EXTENSION = '.xlsx';
export const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
export const PPTX_EXTENSION = '.pptx';
export const PPTM_MIME = 'application/vnd.ms-powerpoint.presentation.macroEnabled.12';
export const POTM_MIME = 'application/vnd.ms-powerpoint.template.macroEnabled.12';

export const IMAGE_PNG_MIME = 'image/png';
export const IMAGE_JPEG_MIME = 'image/jpeg';
export const IMAGE_WEBP_MIME = 'image/webp';
export const IMAGE_TIFF_MIME = 'image/tiff';
export const IMAGE_MIMES = Object.freeze([
  IMAGE_PNG_MIME,
  IMAGE_JPEG_MIME,
  IMAGE_WEBP_MIME,
  IMAGE_TIFF_MIME,
]);
export const IMAGE_EXTENSIONS = Object.freeze([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.tif',
  '.tiff',
]);

const EXT_MIME = new Map([
  ['.txt', 'text/plain'],
  ['.md', 'text/markdown'],
  ['.csv', 'text/csv'],
  ['.json', 'application/json'],
  ['.pdf', 'application/pdf'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  [PPTX_EXTENSION, PPTX_MIME],
  [XLSX_EXTENSION, XLSX_MIME],
  ['.docm', 'application/vnd.ms-word.document.macroEnabled.12'],
  ['.pptm', PPTM_MIME],
  ['.potm', POTM_MIME],
  ['.xlsm', 'application/vnd.ms-excel.sheet.macroEnabled.12'],
  ['.xltm', 'application/vnd.ms-excel.template.macroEnabled.12'],
  ['.png', IMAGE_PNG_MIME],
  ['.jpg', IMAGE_JPEG_MIME],
  ['.jpeg', IMAGE_JPEG_MIME],
  ['.webp', IMAGE_WEBP_MIME],
  ['.tif', IMAGE_TIFF_MIME],
  ['.tiff', IMAGE_TIFF_MIME],
]);

// Macro-enabled presentation extensions are mapped by extensionMime() but are
// deliberately excluded here: the receive path rejects them as active content
// before a ZIP could ever be routed to a parser.
const OOXML_ZIP_EXTENSIONS = new Set(['.docx', PPTX_EXTENSION, XLSX_EXTENSION]);

const DEFAULT_PARSER_NAME = 'custom';
const DEFAULT_PARSER_VERSION = '1';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeMime(mime) {
  if (mime === undefined || mime === null || mime === '') return null;
  if (typeof mime !== 'string') throw new TypeError('parser.mime must be a string');
  const value = mime.trim().toLowerCase();
  if (value === '') return null;
  if (!value.includes('/')) throw new TypeError('parser.mime must look like type/subtype');
  return value;
}

function normalizeExtension(extension) {
  if (typeof extension !== 'string' || extension.trim() === '') {
    throw new TypeError('parser.extensions entries must be non-empty strings');
  }
  const value = extension.trim().toLowerCase();
  return value.startsWith('.') ? value : `.${value}`;
}

function normalizeParserDefinition(definition) {
  if (!isRecord(definition)) throw new TypeError('parser registration must be an object');
  const { mime, mimes = [], extensions = [], parse } = definition;
  if (typeof parse !== 'function') throw new TypeError('parser.parse must be a function');
  if (!Array.isArray(mimes)) throw new TypeError('parser.mimes must be an array');
  if (!Array.isArray(extensions)) throw new TypeError('parser.extensions must be an array');
  const normalizedMimes = [];
  if (mime !== undefined) {
    const normalizedMime = normalizeMime(mime);
    if (normalizedMime) normalizedMimes.push(normalizedMime);
  }
  for (const value of mimes) {
    const normalizedMime = normalizeMime(value);
    if (!normalizedMime) {
      throw new TypeError('parser.mimes entries must be non-empty mime strings');
    }
    normalizedMimes.push(normalizedMime);
  }
  const uniqueMimes = [...new Set(normalizedMimes)];
  const normalizedExtensions = [...new Set(extensions.map(normalizeExtension))];
  if (uniqueMimes.length === 0 && normalizedExtensions.length === 0) {
    throw new TypeError('parser must register a mime or at least one extension');
  }
  return Object.freeze({
    name: String(definition.name ?? DEFAULT_PARSER_NAME).trim() || DEFAULT_PARSER_NAME,
    version: String(definition.version ?? DEFAULT_PARSER_VERSION).trim() || DEFAULT_PARSER_VERSION,
    mime: uniqueMimes[0] ?? null,
    mimes: Object.freeze(uniqueMimes),
    extensions: Object.freeze(normalizedExtensions),
    parse,
  });
}

export function extensionMime(fileName) {
  return EXT_MIME.get(extname(String(fileName)).toLowerCase()) ?? 'application/octet-stream';
}

export function detectMime(bytes, fileName = '') {
  const data = Buffer.from(bytes);
  if (data.subarray(0, 5).toString('ascii') === '%PDF-') return 'application/pdf';
  if (data.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return IMAGE_PNG_MIME;
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return IMAGE_JPEG_MIME;
  if (
    data.subarray(0, 4).toString('ascii') === 'RIFF'
    && data.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return IMAGE_WEBP_MIME;
  }
  if (
    data.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 0x2a, 0x00]))
    || data.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0x00, 0x2a]))
  ) {
    return IMAGE_TIFF_MIME;
  }
  if (data.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    // DOCX/PPTX/XLSX are ZIP containers. A ZIP signature alone must stay an
    // archive, but these known OOXML extensions are safe to route to their
    // registered parser without inspecting ZIP contents.
    const extension = extname(String(fileName)).toLowerCase();
    if (OOXML_ZIP_EXTENSIONS.has(extension)) return EXT_MIME.get(extension);
    return 'application/zip';
  }
  if (data.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) {
    return 'application/x-ole-storage';
  }
  return extensionMime(fileName);
}

export function parsePlainText({ bytes, fileName = 'document.txt' } = {}) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const text = normalizeText(decoder.decode(bytes));
  return {
    parserName: 'plain-text',
    parserVersion: '1',
    blocks: [{ ordinal: 0, blockType: 'text', text, locator: { fileName } }],
    diagnostics: { encoding: 'utf-8', blockCount: 1 },
  };
}

/**
 * Validate the adapter boundary before any artifact or chunk is written.
 * Parsers must return blocks; locator, diagnostics, and block metadata are
 * optional, but when present they must keep their documented shape.
 */
export function validateParserResult(result) {
  if (!isRecord(result)) throw new TypeError('parser result must be an object');
  if (!Array.isArray(result.blocks)) throw new TypeError('parser result must contain blocks[]');
  for (const [ordinal, block] of result.blocks.entries()) {
    if (!isRecord(block)) throw new TypeError(`parser block ${ordinal} must be an object`);
    if (typeof block.text !== 'string') throw new TypeError(`parser block ${ordinal} has no text`);
    if (block.locator !== undefined && !isRecord(block.locator)) {
      throw new TypeError(`parser block ${ordinal} locator must be an object`);
    }
    if (block.metadata !== undefined && !isRecord(block.metadata)) {
      throw new TypeError(`parser block ${ordinal} metadata must be an object`);
    }
    if (
      block.ocrConfidence !== undefined
      && block.ocrConfidence !== null
      && (typeof block.ocrConfidence !== 'number'
        || !Number.isFinite(block.ocrConfidence)
        || block.ocrConfidence < 0
        || block.ocrConfidence > 1)
    ) {
      throw new TypeError(`parser block ${ordinal} ocrConfidence must be in [0, 1]`);
    }
  }
  if (result.diagnostics !== undefined && !isRecord(result.diagnostics)) {
    throw new TypeError('parser result diagnostics must be an object');
  }
  return result;
}

export function createParserRegistry() {
  const byMime = new Map();
  const byExtension = new Map();
  return {
    register(definition) {
      const entry = normalizeParserDefinition(definition);
      for (const mime of entry.mimes) byMime.set(mime, entry);
      for (const extension of entry.extensions) byExtension.set(extension, entry);
      return this;
    },
    resolveEntry({ mime, fileName } = {}) {
      const mimeKey = typeof mime === 'string' ? mime.trim().toLowerCase() : '';
      return (mimeKey ? byMime.get(mimeKey) : null)
        ?? byExtension.get(extname(String(fileName)).toLowerCase())
        ?? null;
    },
    resolve(input) {
      return this.resolveEntry(input)?.parse ?? null;
    },
  };
}

export function createDefaultParserRegistry() {
  return createParserRegistry().register({
    name: 'plain-text',
    version: '1',
    mime: 'text/plain',
    extensions: ['.txt', '.md', '.csv', '.json'],
    parse: parsePlainText,
  });
}
