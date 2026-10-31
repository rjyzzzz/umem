import { extname } from 'node:path';
import { normalizeText } from './normalize.js';
import { extensionMime, IMAGE_EXTENSIONS, IMAGE_MIMES } from './parsers.js';

/**
 * OCR adapter boundary.
 *
 * This module does not import, install, download, or discover an OCR engine.
 * The caller injects `ocr` and, for PDF/multi-page input, `rasterize`. The
 * parser only calls those functions. It performs no network access, evaluates
 * no XML or script, and never returns raw page images or base64 in parser
 * blocks, diagnostics, or error messages.
 */

export const OCR_PAGE_BLOCK_TYPE = 'ocr-page';
export const OCR_SOURCE = 'ocr';
export const OCR_IMAGE_MIMES = IMAGE_MIMES;
export const OCR_IMAGE_EXTENSIONS = IMAGE_EXTENSIONS;

export const DEFAULT_OCR_LIMITS = Object.freeze({
  maxPages: 50,
  maxTextChars: 1_000_000,
  maxPageTextChars: 100_000,
  maxInputBytes: 20 * 1024 * 1024,
});

export const OCR_ERROR_CODES = Object.freeze({
  NOT_CONFIGURED: 'OCR_NOT_CONFIGURED',
  INPUT_INVALID: 'OCR_INPUT_INVALID',
  INPUT_TOO_LARGE: 'OCR_INPUT_TOO_LARGE',
  RASTERIZER_REQUIRED: 'OCR_RASTERIZER_REQUIRED',
  RASTERIZE_FAILED: 'OCR_RASTERIZE_FAILED',
  RASTERIZE_INVALID: 'OCR_RASTERIZE_INVALID',
  PAGE_IMAGE_INVALID: 'OCR_PAGE_IMAGE_INVALID',
  PAGE_LIMIT_EXCEEDED: 'OCR_PAGE_LIMIT_EXCEEDED',
  ENGINE_FAILED: 'OCR_ENGINE_FAILED',
  PAGE_OUTPUT_INVALID: 'OCR_PAGE_OUTPUT_INVALID',
  PAGE_NUMBER_INVALID: 'OCR_PAGE_NUMBER_INVALID',
  PAGE_TEXT_LIMIT_EXCEEDED: 'OCR_PAGE_TEXT_LIMIT_EXCEEDED',
  TEXT_LIMIT_EXCEEDED: 'OCR_TEXT_LIMIT_EXCEEDED',
});

const PAGE_STRUCTURE_LIMITS = Object.freeze({
  maxDepth: 8,
  maxArrayLength: 2000,
  maxKeys: 64,
  maxKeyChars: 128,
});
const MAX_LANGUAGE_CHARS = 32;
const REVIEW_CONFIDENCE = 0.6;

function configurationError(code, message) {
  const error = new TypeError(message);
  error.code = code;
  return error;
}

function ocrError(code, message, detail) {
  const error = new Error(message);
  error.code = code;
  if (detail !== undefined) error.detail = detail;
  return error;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function normalizePositiveInteger(value, optionName, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`createOcrTextParser ${optionName} must be a positive integer`);
  }
  return value;
}

function normalizeExtensionList(value) {
  if (!Array.isArray(value)) throw new TypeError('createOcrTextParser extensions must be an array');
  return [...new Set(value.map((entry) => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new TypeError('createOcrTextParser extensions entries must be non-empty strings');
    }
    const normalized = entry.trim().toLowerCase();
    return normalized.startsWith('.') ? normalized : `.${normalized}`;
  }))];
}

function normalizeFactoryMime(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError('createOcrTextParser mimes entries must be non-empty mime strings');
  }
  const normalized = value.trim().toLowerCase();
  if (!normalized.includes('/')) {
    throw new TypeError('createOcrTextParser mimes entries must look like type/subtype');
  }
  return normalized;
}

function normalizeFactoryMimes(mime, mimes) {
  const values = [];
  if (mime !== undefined) values.push(normalizeFactoryMime(mime));
  if (mimes !== undefined) {
    if (!Array.isArray(mimes)) throw new TypeError('createOcrTextParser mimes must be an array');
    for (const entry of mimes) values.push(normalizeFactoryMime(entry));
  }
  if (mime === undefined && mimes === undefined) values.push(...IMAGE_MIMES);
  return [...new Set(values)];
}

function toBytes(value, code, message) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  throw ocrError(code, message);
}

function normalizeInputMime(mime) {
  if (mime === undefined || mime === null || mime === '') return null;
  if (typeof mime !== 'string') {
    throw ocrError(OCR_ERROR_CODES.INPUT_INVALID, 'ocr mime must be a string');
  }
  const value = mime.trim().toLowerCase();
  return value === '' ? null : value;
}

function isImageInput(mime, fileName) {
  if (mime !== null) {
    if (IMAGE_MIMES.includes(mime)) return true;
    // A known non-image MIME (for example application/pdf) must win over a
    // misleading image extension, so a renamed PDF still needs rasterization.
    if (mime !== 'application/octet-stream') return false;
  }
  const extension = extname(String(fileName)).toLowerCase();
  return IMAGE_EXTENSIONS.includes(extension);
}

function invalidStructuredValue(code, path, reason, limit) {
  return ocrError(code, 'ocr result contains invalid structured data', {
    path,
    reason,
    ...(limit === undefined ? {} : { limit }),
  });
}

/**
 * Validate a bounded, JSON-like value. Functions, symbols, bigints, undefined,
 * non-finite numbers, class instances, Map/Set/Date-like objects, cycles, and
 * oversized objects/strings/arrays are rejected instead of being retained.
 */
function validateStructuredValue(value, {
  code,
  maxStringChars,
  maxDepth = PAGE_STRUCTURE_LIMITS.maxDepth,
  maxArrayLength = PAGE_STRUCTURE_LIMITS.maxArrayLength,
  maxKeys = PAGE_STRUCTURE_LIMITS.maxKeys,
  path = 'value',
} = {}) {
  const stack = new Set();

  function walk(current, currentPath, depth) {
    if (depth > maxDepth) {
      throw invalidStructuredValue(code, currentPath, 'nesting-too-deep', maxDepth);
    }
    if (typeof current === 'string') {
      if (current.length > maxStringChars) {
        throw invalidStructuredValue(code, currentPath, 'string-too-long', maxStringChars);
      }
      return;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) {
        throw invalidStructuredValue(code, currentPath, 'non-finite-number');
      }
      return;
    }
    if (typeof current === 'boolean' || current === null) return;
    if (typeof current !== 'object') {
      throw invalidStructuredValue(code, currentPath, 'non-json-value');
    }
    if (stack.has(current)) {
      throw invalidStructuredValue(code, currentPath, 'cycle');
    }
    if (Array.isArray(current)) {
      if (current.length > maxArrayLength) {
        throw invalidStructuredValue(code, currentPath, 'array-too-long', maxArrayLength);
      }
      stack.add(current);
      for (let index = 0; index < current.length; index += 1) {
        walk(current[index], `${currentPath}[${index}]`, depth + 1);
      }
      stack.delete(current);
      return;
    }
    if (!isPlainObject(current)) {
      throw invalidStructuredValue(code, currentPath, 'non-plain-object');
    }
    const keys = Object.keys(current);
    if (keys.length !== Object.getOwnPropertyNames(current).length) {
      throw invalidStructuredValue(code, currentPath, 'non-enumerable-property');
    }
    if (Object.getOwnPropertySymbols(current).length > 0) {
      throw invalidStructuredValue(code, currentPath, 'symbol-key');
    }
    if (keys.length > maxKeys) {
      throw invalidStructuredValue(code, currentPath, 'too-many-keys', maxKeys);
    }
    stack.add(current);
    for (const key of keys) {
      if (key.length > PAGE_STRUCTURE_LIMITS.maxKeyChars) {
        throw invalidStructuredValue(
          code,
          currentPath,
          'key-too-long',
          PAGE_STRUCTURE_LIMITS.maxKeyChars,
        );
      }
      if (current[key] === undefined) {
        throw invalidStructuredValue(code, `${currentPath}.${key}`, 'undefined-value');
      }
      walk(current[key], `${currentPath}.${key}`, depth + 1);
    }
    stack.delete(current);
  }

  walk(value, path, 0);
}

function normalizeConfidence(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw ocrError(OCR_ERROR_CODES.PAGE_OUTPUT_INVALID, 'ocr confidence must be a finite number in [0, 1]');
  }
  return value;
}

function normalizeLanguage(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw ocrError(OCR_ERROR_CODES.PAGE_OUTPUT_INVALID, 'ocr language must be a string');
  }
  const normalized = value.trim();
  if (normalized === '') return null;
  if (
    normalized.length > MAX_LANGUAGE_CHARS
    || /[\u0000-\u001f\u007f]/.test(normalized)
  ) {
    throw ocrError(OCR_ERROR_CODES.PAGE_OUTPUT_INVALID, 'ocr language is invalid');
  }
  return normalized;
}

function pageRecords(result, limits) {
  if (typeof result === 'string') return [{ text: result }];
  if (Array.isArray(result)) {
    if (result.length > PAGE_STRUCTURE_LIMITS.maxArrayLength) {
      throw ocrError(
        OCR_ERROR_CODES.PAGE_OUTPUT_INVALID,
        'ocr returned too many pages',
        { limit: PAGE_STRUCTURE_LIMITS.maxArrayLength },
      );
    }
    return result;
  }
  if (!isPlainObject(result)) {
    throw ocrError(OCR_ERROR_CODES.PAGE_OUTPUT_INVALID, 'ocr must return a page text or { pages }');
  }
  if (Array.isArray(result.pages)) {
    const { pages, ...rest } = result;
    if (Object.keys(rest).length > 0) {
      validateStructuredValue(rest, {
        code: OCR_ERROR_CODES.PAGE_OUTPUT_INVALID,
        maxStringChars: limits.maxPageTextChars,
        path: 'result',
      });
    }
    if (pages.length > PAGE_STRUCTURE_LIMITS.maxArrayLength) {
      throw ocrError(
        OCR_ERROR_CODES.PAGE_OUTPUT_INVALID,
        'ocr returned too many pages',
        { limit: PAGE_STRUCTURE_LIMITS.maxArrayLength },
      );
    }
    return pages;
  }
  if (typeof result.text === 'string') return [result];
  throw ocrError(OCR_ERROR_CODES.PAGE_OUTPUT_INVALID, 'ocr must return a page text or { pages }');
}

function segmentedCount(record, key, limits) {
  const value = record[key];
  if (value === undefined) return 0;
  if (!Array.isArray(value)) {
    throw ocrError(OCR_ERROR_CODES.PAGE_OUTPUT_INVALID, `ocr ${key} must be an array`);
  }
  for (const item of value) {
    if (typeof item === 'string') {
      if (item.length > limits.maxPageTextChars) {
        throw ocrError(
          OCR_ERROR_CODES.PAGE_TEXT_LIMIT_EXCEEDED,
          `ocr ${key} text exceeds maxPageTextChars`,
          { maxPageTextChars: limits.maxPageTextChars },
        );
      }
      continue;
    }
    if (!isPlainObject(item)) {
      throw ocrError(OCR_ERROR_CODES.PAGE_OUTPUT_INVALID, `ocr ${key} entries must be strings or objects`);
    }
  }
  return value.length;
}

function normalizeOcrPage(record, {
  expectedPageNumber,
  pageCount,
  seenPageNumbers,
  lastPageNumber,
  imageIndex,
  limits,
}) {
  const page = typeof record === 'string' ? { text: record } : record;
  if (!isPlainObject(page)) {
    throw ocrError(OCR_ERROR_CODES.PAGE_OUTPUT_INVALID, 'ocr page must be a string or object');
  }
  if (typeof page.text !== 'string') {
    throw ocrError(OCR_ERROR_CODES.PAGE_OUTPUT_INVALID, 'ocr page text must be a string');
  }
  if (page.text.length > limits.maxPageTextChars) {
    throw ocrError(
      OCR_ERROR_CODES.PAGE_TEXT_LIMIT_EXCEEDED,
      'ocr page text exceeds maxPageTextChars',
      { maxPageTextChars: limits.maxPageTextChars },
    );
  }

  let declaredPageNumber;
  if (page.pageNumber !== undefined && page.page !== undefined && page.pageNumber !== page.page) {
    throw ocrError(OCR_ERROR_CODES.PAGE_NUMBER_INVALID, 'ocr page number is inconsistent');
  }
  if (page.pageNumber !== undefined) declaredPageNumber = page.pageNumber;
  else if (page.page !== undefined) declaredPageNumber = page.page;

  if (declaredPageNumber !== undefined) {
    if (
      !Number.isInteger(declaredPageNumber)
      || declaredPageNumber < 1
      || declaredPageNumber > pageCount
    ) {
      throw ocrError(
        OCR_ERROR_CODES.PAGE_NUMBER_INVALID,
        'ocr page number is outside the allowed page range',
        { pageCount },
      );
    }
    if (declaredPageNumber !== expectedPageNumber) {
      throw ocrError(
        OCR_ERROR_CODES.PAGE_NUMBER_INVALID,
        'ocr page number is duplicated, descending, or out of order',
        { expectedPageNumber, pageNumber: declaredPageNumber },
      );
    }
  }

  const pageNumber = declaredPageNumber ?? expectedPageNumber;
  if (seenPageNumbers.has(pageNumber) || pageNumber <= lastPageNumber) {
    throw ocrError(
      OCR_ERROR_CODES.PAGE_NUMBER_INVALID,
      'ocr page number is duplicated, descending, or out of order',
      { pageNumber },
    );
  }

  validateStructuredValue(page, {
    code: OCR_ERROR_CODES.PAGE_OUTPUT_INVALID,
    maxStringChars: limits.maxPageTextChars,
    path: 'page',
  });

  const metadata = page.metadata;
  let metadataConfidence;
  let metadataLanguage;
  if (metadata !== undefined) {
    if (!isPlainObject(metadata)) {
      throw ocrError(OCR_ERROR_CODES.PAGE_OUTPUT_INVALID, 'ocr page metadata must be a plain object');
    }
    metadataConfidence = metadata.confidence;
    metadataLanguage = metadata.language;
  }

  const confidence = normalizeConfidence(
    page.confidence !== undefined ? page.confidence : metadataConfidence,
  );
  const language = normalizeLanguage(
    page.language !== undefined ? page.language : metadataLanguage,
  );
  const lineCount = segmentedCount(page, 'lines', limits);
  const blockCount = segmentedCount(page, 'blocks', limits);
  const text = normalizeText(page.text);
  if (text.length > limits.maxPageTextChars) {
    throw ocrError(
      OCR_ERROR_CODES.PAGE_TEXT_LIMIT_EXCEEDED,
      'ocr page text exceeds maxPageTextChars',
      { maxPageTextChars: limits.maxPageTextChars },
    );
  }

  return {
    pageNumber,
    imageIndex,
    text,
    confidence,
    language,
    lineCount,
    blockCount,
  };
}

function normalizePageImage(value, index, { maxInputBytes, defaultMime }) {
  let rawBytes;
  let rawMime;
  let rawPageNumber;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array || value instanceof ArrayBuffer) {
    rawBytes = value;
  } else if (ArrayBuffer.isView(value)) {
    rawBytes = value;
  } else if (isPlainObject(value)) {
    rawBytes = value.bytes ?? value.image ?? value.data;
    rawMime = value.mime;
    rawPageNumber = value.pageNumber;
  } else {
    throw ocrError(OCR_ERROR_CODES.PAGE_IMAGE_INVALID, 'ocr rasterizer returned an invalid page image');
  }

  const bytes = toBytes(
    rawBytes,
    OCR_ERROR_CODES.PAGE_IMAGE_INVALID,
    'ocr page image must be a Buffer or Uint8Array',
  );
  if (bytes.length === 0) {
    throw ocrError(OCR_ERROR_CODES.PAGE_IMAGE_INVALID, 'ocr page image is empty');
  }
  if (bytes.length > maxInputBytes) {
    throw ocrError(
      OCR_ERROR_CODES.INPUT_TOO_LARGE,
      'ocr page image exceeds maxInputBytes',
      { kind: 'page-image', maxInputBytes, actualBytes: bytes.length },
    );
  }

  let mime = defaultMime;
  if (rawMime !== undefined && rawMime !== null) {
    if (typeof rawMime !== 'string' || rawMime.trim() === '') {
      throw ocrError(OCR_ERROR_CODES.RASTERIZE_INVALID, 'ocr page image mime must be a string');
    }
    mime = rawMime.trim().toLowerCase();
  }

  if (rawPageNumber !== undefined) {
    if (!Number.isInteger(rawPageNumber) || rawPageNumber !== index + 1) {
      throw ocrError(
        OCR_ERROR_CODES.RASTERIZE_INVALID,
        'ocr rasterizer page numbers must be stable and sequential',
      );
    }
  }

  return {
    bytes,
    mime: mime ?? 'application/octet-stream',
    pageNumber: index + 1,
  };
}

function normalizeRasterizedPages(value, { maxPages, maxInputBytes, defaultMime }) {
  let pages;
  let declaredPageCount;
  if (Array.isArray(value)) {
    pages = value;
  } else if (isPlainObject(value) && Array.isArray(value.pages)) {
    pages = value.pages;
    declaredPageCount = value.pageCount;
  } else if (isPlainObject(value) && Array.isArray(value.images)) {
    pages = value.images;
    declaredPageCount = value.pageCount;
  } else if (
    isPlainObject(value)
    && (value.bytes !== undefined || value.image !== undefined || value.data !== undefined)
  ) {
    pages = [value];
  } else if (Buffer.isBuffer(value) || value instanceof Uint8Array || value instanceof ArrayBuffer) {
    pages = [value];
  } else if (ArrayBuffer.isView(value)) {
    pages = [value];
  } else {
    throw ocrError(
      OCR_ERROR_CODES.RASTERIZE_INVALID,
      'ocr rasterizer must return page images',
    );
  }

  if (
    declaredPageCount !== undefined
    && declaredPageCount !== null
    && declaredPageCount !== pages.length
  ) {
    throw ocrError(
      OCR_ERROR_CODES.RASTERIZE_INVALID,
      'ocr rasterizer pageCount does not match page images',
    );
  }
  if (pages.length > maxPages) {
    throw ocrError(
      OCR_ERROR_CODES.PAGE_LIMIT_EXCEEDED,
      'ocr page count exceeds maxPages',
      { maxPages, pageCount: pages.length },
    );
  }
  return pages.map((page, index) => normalizePageImage(page, index, {
    maxInputBytes,
    defaultMime,
  }));
}

function round4(value) {
  return Math.round(value * 10_000) / 10_000;
}

function confidenceSummary(pages) {
  const values = pages
    .map((page) => page.confidence)
    .filter((value) => value !== null);
  if (values.length === 0) {
    return { count: 0, min: null, max: null, average: null };
  }
  const sum = values.reduce((total, value) => total + value, 0);
  return {
    count: values.length,
    min: round4(Math.min(...values)),
    max: round4(Math.max(...values)),
    average: round4(sum / values.length),
  };
}

/**
 * Create a parser definition for a caller-injected OCR engine.
 *
 * `ocr` is called once per page image with
 * `{ bytes, fileName, mime, pageNumber, pageCount, documentId, metadata }` and
 * may return a string, a page object with a string `text`, an array of page
 * objects, or `{ pages: [...] }`. Page numbers are optional; when present they
 * must be sequential, unique, in range, and match the image position.
 *
 * For non-image input (for example a PDF), `rasterize` is required. It is called
 * with `{ bytes, fileName, mime, documentId, maxPages, metadata }` and must
 * return page images as Buffers/Uint8Arrays, `{ bytes, mime }` objects, or
 * `{ pages | images: [...] }`. The parser never rasterizes by itself.
 *
 * The default registration is image-only: PNG, JPEG, WebP, and TIFF. PDF is
 * intentionally not registered by default so an OCR parser cannot silently
 * replace the normal text-PDF adapter. A caller can opt into PDF scans by
 * passing `mimes: ['application/pdf']` and `extensions: ['.pdf']` explicitly.
 */
export function createOcrTextParser({
  ocr,
  rasterize,
  name = 'ocr-text',
  version = '1',
  extensions,
  mimes,
  mime,
  maxPages = DEFAULT_OCR_LIMITS.maxPages,
  maxTextChars = DEFAULT_OCR_LIMITS.maxTextChars,
  maxPageTextChars = DEFAULT_OCR_LIMITS.maxPageTextChars,
  maxInputBytes = DEFAULT_OCR_LIMITS.maxInputBytes,
} = {}) {
  if (typeof ocr !== 'function') {
    throw configurationError(
      OCR_ERROR_CODES.NOT_CONFIGURED,
      'createOcrTextParser requires ocr({ bytes, pageNumber, pageCount, ... })',
    );
  }
  if (rasterize !== undefined && rasterize !== null && typeof rasterize !== 'function') {
    throw new TypeError('createOcrTextParser rasterize must be a function');
  }

  const parserName = String(name).trim() || 'ocr-text';
  const parserVersion = String(version).trim() || '1';
  const parserExtensions = normalizeExtensionList(
    extensions === undefined ? IMAGE_EXTENSIONS : extensions,
  );
  const parserMimes = normalizeFactoryMimes(mime, mimes);
  if (parserExtensions.length === 0 && parserMimes.length === 0) {
    throw new TypeError('createOcrTextParser must register a mime or at least one extension');
  }

  const limits = Object.freeze({
    maxPages: normalizePositiveInteger(maxPages, 'maxPages', DEFAULT_OCR_LIMITS.maxPages),
    maxTextChars: normalizePositiveInteger(
      maxTextChars,
      'maxTextChars',
      DEFAULT_OCR_LIMITS.maxTextChars,
    ),
    maxPageTextChars: normalizePositiveInteger(
      maxPageTextChars,
      'maxPageTextChars',
      DEFAULT_OCR_LIMITS.maxPageTextChars,
    ),
    maxInputBytes: normalizePositiveInteger(
      maxInputBytes,
      'maxInputBytes',
      DEFAULT_OCR_LIMITS.maxInputBytes,
    ),
  });

  async function parse({ bytes, mime: inputMime, fileName, metadata, documentId } = {}) {
    const data = toBytes(
      bytes,
      OCR_ERROR_CODES.INPUT_INVALID,
      'ocr parse requires bytes as a Buffer or Uint8Array',
    );
    if (data.length === 0) {
      throw ocrError(OCR_ERROR_CODES.INPUT_INVALID, 'ocr parse bytes must not be empty');
    }
    if (data.length > limits.maxInputBytes) {
      throw ocrError(
        OCR_ERROR_CODES.INPUT_TOO_LARGE,
        'ocr input exceeds maxInputBytes',
        { maxInputBytes: limits.maxInputBytes, actualBytes: data.length },
      );
    }

    const normalizedMime = normalizeInputMime(inputMime);
    const normalizedFileName = typeof fileName === 'string' ? fileName : '';
    const imageInput = isImageInput(normalizedMime, normalizedFileName);

    let pageImages;
    let source;
    if (imageInput) {
      const imageMime = normalizedMime !== null && IMAGE_MIMES.includes(normalizedMime)
        ? normalizedMime
        : extensionMime(normalizedFileName);
      pageImages = [{
        bytes: data,
        mime: IMAGE_MIMES.includes(imageMime) ? imageMime : 'application/octet-stream',
        pageNumber: 1,
      }];
      source = 'image';
    } else {
      if (typeof rasterize !== 'function') {
        throw ocrError(
          OCR_ERROR_CODES.RASTERIZER_REQUIRED,
          'ocr requires an injected rasterize function for non-image input',
          { mime: normalizedMime ?? 'application/octet-stream' },
        );
      }
      let rasterized;
      try {
        rasterized = await rasterize({
          bytes: data,
          fileName: normalizedFileName,
          mime: normalizedMime,
          documentId,
          maxPages: limits.maxPages,
          metadata,
        });
      } catch {
        // Never copy the rasterizer message: it may contain source text,
        // page content, or an encoded image.
        throw ocrError(OCR_ERROR_CODES.RASTERIZE_FAILED, 'ocr rasterizer failed');
      }
      pageImages = normalizeRasterizedPages(rasterized, {
        maxPages: limits.maxPages,
        maxInputBytes: limits.maxInputBytes,
        defaultMime: 'image/png',
      });
      source = 'rasterized';
    }

    const pageCount = pageImages.length;
    const pages = [];
    const seenPageNumbers = new Set();
    let lastPageNumber = 0;
    let totalTextChars = 0;
    let lineCount = 0;
    let blockCount = 0;

    for (const [index, image] of pageImages.entries()) {
      const expectedPageNumber = index + 1;
      let result;
      try {
        result = await ocr({
          bytes: image.bytes,
          fileName: normalizedFileName,
          mime: image.mime,
          pageNumber: expectedPageNumber,
          pageCount,
          documentId,
          metadata,
        });
      } catch {
        // The original error message is deliberately discarded.
        throw ocrError(OCR_ERROR_CODES.ENGINE_FAILED, 'ocr engine failed');
      }

      const records = pageRecords(result, limits);
      if (records.length === 0) {
        throw ocrError(OCR_ERROR_CODES.PAGE_OUTPUT_INVALID, 'ocr returned no page output');
      }

      for (const [offset, record] of records.entries()) {
        const page = normalizeOcrPage(record, {
          expectedPageNumber: expectedPageNumber + offset,
          pageCount,
          seenPageNumbers,
          lastPageNumber,
          imageIndex: expectedPageNumber,
          limits,
        });
        pages.push(page);
        seenPageNumbers.add(page.pageNumber);
        lastPageNumber = page.pageNumber;
        totalTextChars += page.text.length;
        lineCount += page.lineCount;
        blockCount += page.blockCount;
        if (totalTextChars > limits.maxTextChars) {
          throw ocrError(
            OCR_ERROR_CODES.TEXT_LIMIT_EXCEEDED,
            'ocr text exceeds maxTextChars',
            { maxTextChars: limits.maxTextChars, textChars: totalTextChars },
          );
        }
      }

      if (records.length !== 1) {
        throw ocrError(
          OCR_ERROR_CODES.PAGE_OUTPUT_INVALID,
          'ocr must return one page per page image',
          { expectedPageNumber, actualPageCount: records.length },
        );
      }
    }

    const blocks = pages.map((page, ordinal) => ({
      ordinal,
      kind: OCR_PAGE_BLOCK_TYPE,
      blockType: OCR_PAGE_BLOCK_TYPE,
      text: page.text,
      locator: {
        page: page.pageNumber,
        source: OCR_SOURCE,
        ...(source === 'rasterized' ? { image: page.imageIndex } : {}),
      },
      ...(page.language === null ? {} : { language: page.language }),
      ...(page.confidence === null ? {} : { ocrConfidence: page.confidence }),
    }));

    const summary = confidenceSummary(pages);
    const textFound = pages.some((page) => page.text.length > 0);
    const needsReview = (
      pages.length === 0
      || !textFound
      || summary.count === 0
      || summary.min < REVIEW_CONFIDENCE
    );

    return {
      parserName,
      parserVersion,
      blocks,
      diagnostics: {
        ocr: true,
        format: 'ocr',
        source,
        engine: parserName,
        engineVersion: parserVersion,
        pageCount: pages.length,
        textFound,
        textChars: totalTextChars,
        lineCount,
        blockCount,
        confidenceSummary: summary,
        needsReview,
        adapter: parserName,
      },
    };
  }

  return {
    name: parserName,
    version: parserVersion,
    mime: parserMimes[0] ?? null,
    mimes: Object.freeze(parserMimes),
    extensions: Object.freeze(parserExtensions),
    parse,
  };
}
