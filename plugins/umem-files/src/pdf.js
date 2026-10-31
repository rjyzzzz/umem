import { normalizeText } from './normalize.js';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizePage(page, index) {
  if (typeof page === 'string') return { text: page };
  if (!isRecord(page)) {
    throw new TypeError(`pdf extractText page ${index} must be a string or an object with text`);
  }
  if (typeof page.text !== 'string') {
    throw new TypeError(`pdf extractText page ${index} has no text`);
  }
  return page;
}

function normalizePages(extraction) {
  if (typeof extraction === 'string') return [{ text: extraction }];
  if (Array.isArray(extraction)) return extraction.map(normalizePage);
  if (isRecord(extraction)) {
    if (Array.isArray(extraction.pages)) return extraction.pages.map(normalizePage);
    if (typeof extraction.text === 'string') return [{ text: extraction.text }];
  }
  throw new TypeError('pdf extractText must return a string, a page array, or { pages }');
}

/**
 * Adapter boundary for a local, synchronous text-PDF extractor.
 *
 * This package deliberately does not bundle or download a PDF library. A caller
 * with an already-installed local extractor wraps it here and registers the
 * returned definition. PDFs stay UNSUPPORTED_PARSER until then.
 *
 * The extractor receives only the original bytes and file metadata and returns
 * one of: a string, an array of pages, or `{ pages, diagnostics }`. A page is a
 * string or `{ text, pageNumber?, locator?, metadata? }`.
 */
export function createTextPdfParser({ extractText, name = 'text-pdf', version = '1' } = {}) {
  if (typeof extractText !== 'function') {
    throw new TypeError('createTextPdfParser requires extractText({ bytes, fileName, mime, documentId })');
  }
  const parserName = String(name).trim() || 'text-pdf';
  const parserVersion = String(version).trim() || '1';

  function parse({ bytes, fileName = 'document.pdf', mime = 'application/pdf', documentId } = {}) {
    const extraction = extractText({ bytes, fileName, mime, documentId });
    if (extraction && typeof extraction.then === 'function') {
      throw new TypeError('pdf extractText must be synchronous in the P0 ingest API; use a worker for async extractors');
    }
    const pages = normalizePages(extraction);
    const blocks = pages.map((page, index) => {
      const pageNumber = Number.isInteger(page.pageNumber) && page.pageNumber > 0 ? page.pageNumber : index + 1;
      return {
        ordinal: index,
        blockType: 'text',
        text: normalizeText(page.text),
        locator: { fileName, page: pageNumber, ...(isRecord(page.locator) ? page.locator : {}) },
        metadata: isRecord(page.metadata) ? page.metadata : {},
      };
    });
    const extractorDiagnostics = isRecord(extraction?.diagnostics) ? extraction.diagnostics : {};
    return {
      parserName,
      parserVersion,
      blocks,
      diagnostics: {
        ...extractorDiagnostics,
        format: 'pdf',
        pageCount: pages.length,
        textFound: blocks.some((block) => block.text.length > 0),
        adapter: parserName,
      },
    };
  }

  return {
    name: parserName,
    version: parserVersion,
    mime: 'application/pdf',
    extensions: ['.pdf'],
    parse,
  };
}
