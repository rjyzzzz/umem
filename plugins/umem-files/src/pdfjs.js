import { normalizeText } from './normalize.js';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toUint8Array(value) {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }
  throw new TypeError('pdfjs parser bytes must be a Buffer or Uint8Array');
}

const PDFJS_BLOCK_MODES = new Set(['page', 'paragraph']);

export const PDFJS_DEFAULT_LIMITS = Object.freeze({
  maxPages: 2_000,
  maxPageTextChars: 1_000_000,
  maxTextChars: 20_000_000,
  maxBlocks: 200_000,
});

function pdfjsError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeLimit(value, name, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`createPdfJsTextParser ${name} must be a positive integer`);
  }
  return value;
}

const PDFJS_DOCUMENT_OPTION_KEYS = Object.freeze([
  'standardFontDataUrl',
  'cMapUrl',
  'cMapPacked',
  'useSystemFonts',
  'disableFontFace',
]);
const PDFJS_RESOURCE_PATH_KEYS = new Set(['standardFontDataUrl', 'cMapUrl']);
const PDFJS_BOOLEAN_KEYS = new Set(['cMapPacked', 'useSystemFonts', 'disableFontFace']);

function isRemoteResourcePath(value) {
  return /^https?:/i.test(value)
    || /^\/\//.test(value)
    || /^\\\\/.test(value)
    || /^file:\/\/(?!\/)/i.test(value);
}

function normalizeDocumentOptions(value) {
  if (value === undefined) return Object.freeze({});
  if (!isRecord(value)) {
    throw new TypeError('createPdfJsTextParser documentOptions must be a plain object');
  }

  const options = {};
  for (const key of PDFJS_DOCUMENT_OPTION_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const option = value[key];
    if (option === undefined) continue;

    if (PDFJS_RESOURCE_PATH_KEYS.has(key)) {
      if (typeof option !== 'string' || option.trim() === '') {
        throw new TypeError(`PDF.js document option ${key} must be a non-empty local path`);
      }
      if (isRemoteResourcePath(option)) {
        throw new TypeError(`PDF.js document option ${key} must be a local path, not a remote URL`);
      }
      options[key] = option;
      continue;
    }

    if (PDFJS_BOOLEAN_KEYS.has(key)) {
      if (typeof option !== 'boolean') {
        throw new TypeError(`PDF.js document option ${key} must be a boolean`);
      }
      options[key] = option;
    }
  }
  return Object.freeze(options);
}

function needsAsciiWordSeparator(previous, next) {
  if (previous === '' || next === '') return false;
  if (/\s$/.test(previous) || /^\s/.test(next)) return false;
  return /[A-Za-z0-9]$/.test(previous) && /^[A-Za-z0-9]/.test(next);
}

function normalizeBlockMode(value) {
  if (value === undefined) return 'page';
  if (!PDFJS_BLOCK_MODES.has(value)) {
    throw new TypeError("createPdfJsTextParser blockMode must be 'page' or 'paragraph'");
  }
  return value;
}

function pageTextFromContent(content) {
  const items = Array.isArray(content?.items) ? content.items : [];
  let text = '';
  for (const item of items) {
    if (!isRecord(item)) continue;
    if (typeof item.str === 'string' && item.str !== '') {
      if (needsAsciiWordSeparator(text, item.str)) text += ' ';
      text += item.str;
    }
    if (item.hasEOL === true) text += '\n';
  }
  return text;
}

/**
 * Turn PDF.js text items into raw lines, preserving blank lines. `hasEOL` ends
 * the current line, so an explicit empty item (or a whitespace-only item)
 * becomes a paragraph boundary. Literal newlines inside `item.str` are treated
 * the same way so the result stays deterministic for unusual extractors.
 */
function pageLinesFromContent(content) {
  const items = Array.isArray(content?.items) ? content.items : [];
  const lines = [];
  let line = '';
  const endLine = () => {
    lines.push(line);
    line = '';
  };

  for (const item of items) {
    if (!isRecord(item)) continue;
    let endedWithLiteralNewline = false;
    if (typeof item.str === 'string' && item.str !== '') {
      const parts = item.str.split(/\r\n?|\n/);
      endedWithLiteralNewline = parts.length > 1 && parts[parts.length - 1] === '';
      for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
        if (partIndex > 0) endLine();
        const part = parts[partIndex];
        if (part === '') continue;
        if (needsAsciiWordSeparator(line, part)) line += ' ';
        line += part;
      }
    }
    // A literal trailing newline already ended the line; `hasEOL` describes the
    // same boundary, so do not emit a phantom extra blank line for it.
    if (item.hasEOL === true && !endedWithLiteralNewline) endLine();
  }
  if (line !== '') endLine();
  return lines;
}

/**
 * Paragraph segmentation is deliberately structural, not visual:
 *
 * - one or more blank lines close a paragraph, and consecutive non-empty lines
 *   inside that paragraph are joined with `\n`;
 * - when a page has only one non-empty run (no internal blank line), each line
 *   becomes its own block. This prevents a whole page from collapsing into one
 *   block when the extractor never emits blank lines;
 * - `paragraph` and `lineStart`/`lineEnd` are 1-based within the page, and empty
 *   pages produce no blocks at all.
 */
function pageParagraphBlocks(content, { fileName, pageNumber, ordinalStart }) {
  const lines = pageLinesFromContent(content);
  const runs = [];
  let currentRun = [];

  for (let index = 0; index < lines.length; index += 1) {
    const text = normalizeText(lines[index]).trim();
    if (text === '') {
      if (currentRun.length > 0) {
        runs.push(currentRun);
        currentRun = [];
      }
      continue;
    }
    currentRun.push({ text, line: index + 1 });
  }
  if (currentRun.length > 0) runs.push(currentRun);

  const segments = runs.length >= 2
    ? runs
    : runs.flatMap((run) => run.map((line) => [line]));

  const blocks = segments.map((segment, index) => ({
    ordinal: ordinalStart + index,
    blockType: 'text',
    text: normalizeText(segment.map((line) => line.text).join('\n')),
    locator: {
      fileName,
      page: pageNumber,
      paragraph: index + 1,
      lineStart: segment[0].line,
      lineEnd: segment[segment.length - 1].line,
    },
    metadata: {},
  })).filter((block) => block.text.length > 0);

  return { blocks, empty: runs.length === 0 };
}

async function callResource(owner, method) {
  if (!owner || typeof owner[method] !== 'function') return false;
  try {
    await owner[method]();
  } catch {
    // Cleanup failures must not hide the parse result or replace the original
    // PDF.js error that caused the job to fail.
  }
  return true;
}

/**
 * Adapter for a caller-provided PDF.js module.
 *
 * The plugin never installs, downloads, or resolves PDF.js on its own. The
 * caller injects a local module that exposes `getDocument`. Text extraction
 * uses the async PDF.js API and always attempts document cleanup and
 * loading-task destruction in `finally`.
 *
 * `blockMode` selects the block granularity. `'page'` is the default and keeps
 * one block per page (including empty pages) for compatibility. `'paragraph'`
 * emits finer, non-empty blocks derived from `hasEOL`/blank lines and uses a
 * page-scoped `{ fileName, page, paragraph, lineStart, lineEnd }` locator.
 *
 * Only the explicit, local-only `documentOptions` whitelist is forwarded to
 * PDF.js: `standardFontDataUrl`, `cMapUrl`, `cMapPacked`, `useSystemFonts`, and
 * `disableFontFace`. Unknown fields are ignored, `data` and worker flags stay
 * adapter-owned, and remote resource URLs are rejected so the adapter does not
 * turn into a network path by accident.
 *
 * Scanned/image-only PDFs produce empty page text; OCR is a separate parser
 * adapter and is not implemented here.
 *
 * Resource limits are enforced before any block escapes the adapter:
 * `maxPages` rejects a document after `numPages` is known, `maxPageTextChars`
 * bounds one page's emitted text, `maxTextChars` bounds the cumulative emitted
 * text, and `maxBlocks` bounds emitted blocks (useful in paragraph mode). Limit
 * failures use the stable codes `PDF_PAGE_LIMIT_EXCEEDED`,
 * `PDF_PAGE_TEXT_LIMIT_EXCEEDED`, `PDF_TEXT_LIMIT_EXCEEDED`, and
 * `PDF_BLOCK_LIMIT_EXCEEDED`; messages contain counts only, never source text.
 * Document cleanup and loading-task destruction still run in `finally`.
 */
export function createPdfJsTextParser({
  pdfjs,
  name = 'pdfjs-text',
  version = '1',
  documentOptions,
  blockMode: requestedBlockMode,
  maxPages: requestedMaxPages,
  maxPageTextChars: requestedMaxPageTextChars,
  maxTextChars: requestedMaxTextChars,
  maxBlocks: requestedMaxBlocks,
} = {}) {
  if (!pdfjs || typeof pdfjs.getDocument !== 'function') {
    throw new TypeError('createPdfJsTextParser requires a local PDF.js module with getDocument');
  }
  const parserName = String(name).trim() || 'pdfjs-text';
  const parserVersion = String(version).trim() || '1';
  const safeDocumentOptions = normalizeDocumentOptions(documentOptions);
  const blockMode = normalizeBlockMode(requestedBlockMode);
  const maxPages = normalizeLimit(requestedMaxPages, 'maxPages', PDFJS_DEFAULT_LIMITS.maxPages);
  const maxPageTextChars = normalizeLimit(
    requestedMaxPageTextChars,
    'maxPageTextChars',
    PDFJS_DEFAULT_LIMITS.maxPageTextChars,
  );
  const maxTextChars = normalizeLimit(
    requestedMaxTextChars,
    'maxTextChars',
    PDFJS_DEFAULT_LIMITS.maxTextChars,
  );
  const maxBlocks = normalizeLimit(requestedMaxBlocks, 'maxBlocks', PDFJS_DEFAULT_LIMITS.maxBlocks);

  function assertPageTextLimit(pageChars, pageNumber) {
    if (pageChars > maxPageTextChars) {
      throw pdfjsError(
        'PDF_PAGE_TEXT_LIMIT_EXCEEDED',
        `PDF page ${pageNumber} has ${pageChars} characters, exceeding maxPageTextChars (${maxPageTextChars})`,
      );
    }
  }

  function assertTotalTextLimit(totalChars) {
    if (totalChars > maxTextChars) {
      throw pdfjsError(
        'PDF_TEXT_LIMIT_EXCEEDED',
        `PDF text has ${totalChars} characters, exceeding maxTextChars (${maxTextChars})`,
      );
    }
  }

  function assertBlockLimit(blockCount) {
    if (blockCount > maxBlocks) {
      throw pdfjsError(
        'PDF_BLOCK_LIMIT_EXCEEDED',
        `PDF produced ${blockCount} blocks, exceeding maxBlocks (${maxBlocks})`,
      );
    }
  }

  async function parse({ bytes, fileName = 'document.pdf', mime = 'application/pdf', documentId } = {}) {
    const data = toUint8Array(bytes);
    let loadingTask;
    let pdfDocument;
    try {
      loadingTask = pdfjs.getDocument({
        data,
        disableWorker: true,
        useWorkerFetch: false,
        isEvalSupported: false,
        ...safeDocumentOptions,
      });
      pdfDocument = await loadingTask.promise;

      const pageCount = Number.isInteger(pdfDocument?.numPages) && pdfDocument.numPages >= 0
        ? pdfDocument.numPages
        : 0;
      if (pageCount > maxPages) {
        throw pdfjsError(
          'PDF_PAGE_LIMIT_EXCEEDED',
          `PDF has ${pageCount} pages, exceeding maxPages (${maxPages})`,
        );
      }

      const blocks = [];
      let emptyPageCount = 0;
      let totalTextChars = 0;

      for (let index = 0; index < pageCount; index += 1) {
        const pageNumber = index + 1;
        const page = await pdfDocument.getPage(pageNumber);
        const content = await page.getTextContent();

        if (blockMode === 'paragraph') {
          const pageResult = pageParagraphBlocks(content, {
            fileName,
            pageNumber,
            ordinalStart: blocks.length,
          });
          const pageTextChars = pageResult.blocks.reduce(
            (total, block) => total + block.text.length,
            0,
          );
          // Check every limit before the page's blocks are appended, so a
          // rejected parse never exposes a partially built result.
          assertPageTextLimit(pageTextChars, pageNumber);
          totalTextChars += pageTextChars;
          assertTotalTextLimit(totalTextChars);
          assertBlockLimit(blocks.length + pageResult.blocks.length);
          if (pageResult.empty) emptyPageCount += 1;
          blocks.push(...pageResult.blocks);
          continue;
        }

        const text = normalizeText(pageTextFromContent(content));
        assertPageTextLimit(text.length, pageNumber);
        totalTextChars += text.length;
        assertTotalTextLimit(totalTextChars);
        assertBlockLimit(blocks.length + 1);
        if (text.trim() === '') emptyPageCount += 1;
        blocks.push({
          ordinal: index,
          blockType: 'text',
          text,
          locator: { fileName, page: pageNumber },
          metadata: {},
        });
      }

      const textFound = blocks.some((block) => block.text.length > 0);
      return {
        parserName,
        parserVersion,
        blocks,
        pageCount,
        textFound,
        diagnostics: {
          format: 'pdf',
          pageCount,
          textFound,
          adapter: parserName,
          blockMode,
          blockCount: blocks.length,
          emptyPageCount,
        },
      };
    } finally {
      // `cleanup` releases page resources; `destroy` terminates the document
      // and its loading task. Each call is independent so one failure cannot
      // skip the other, and neither masks a parse error.
      if (pdfDocument) {
        await callResource(pdfDocument, 'cleanup');
        await callResource(pdfDocument, 'destroy');
      }
      await callResource(loadingTask, 'destroy');
    }
  }

  return {
    name: parserName,
    version: parserVersion,
    mime: 'application/pdf',
    extensions: ['.pdf'],
    parse,
  };
}
