import { FileStore } from './store.js';
import { createEnrichHandler, createParseHandler } from './handlers.js';

export { FileStore, normalizeKnowledgeName, normalizeKnowledgeTag } from './store.js';
export { createJobRunner, HANDLER_FAILED, HANDLER_NOT_FOUND } from './runner.js';
export { createParseHandler, createEnrichHandler } from './handlers.js';
export {
  createQwenEnricher,
  ENRICHMENT_LIMITS,
  isLocalEndpoint,
  validateEnrichment,
  validateKnowledgeEntities,
  validateKnowledgeRelations,
} from './qwen.js';
export { chunkBlocks, indexTokens } from './chunk.js';
export { createTextPdfParser } from './pdf.js';
export { createPdfJsTextParser, PDFJS_DEFAULT_LIMITS } from './pdfjs.js';
export { createDocxTextParser, extractDocxBlocks } from './docx.js';
export { createXlsxTextParser, XLSX_EXTENSION, XLSX_MIME } from './xlsx.js';
export { createPptxTextParser, PPTX_EXTENSION, PPTX_MIME } from './pptx.js';
export {
  createOcrTextParser,
  DEFAULT_OCR_LIMITS,
  OCR_ERROR_CODES,
  OCR_IMAGE_EXTENSIONS,
  OCR_IMAGE_MIMES,
  OCR_PAGE_BLOCK_TYPE,
  OCR_SOURCE,
} from './ocr.js';
export {
  createDefaultParserRegistry,
  createParserRegistry,
  detectMime,
  extensionMime,
  IMAGE_EXTENSIONS,
  IMAGE_JPEG_MIME,
  IMAGE_MIMES,
  IMAGE_PNG_MIME,
  IMAGE_TIFF_MIME,
  IMAGE_WEBP_MIME,
  parsePlainText,
  validateParserResult,
} from './parsers.js';
export { summarizeEnrichment } from './observability.js';
export { canonicalJson, normalizeText, sha256Bytes, sha256Hex, textHash } from './normalize.js';

export function createFilePlugin(options = {}) {
  const store = new FileStore(options);
  const plugin = {
    store,
    registerParser: (parser) => {
      store.registerParser(parser);
      return plugin;
    },
    ingestFile: (input) => store.ingestFile(input),
    ingestText: (input) => store.ingestText(input),
    receiveFile: (input) => store.receiveFile(input),
    receiveBytes: (input) => store.receiveBytes(input),
    commitParsedDocument: (documentId, parsed, options) => store.commitParsedDocument(documentId, parsed, options),
    createParseHandler: () => createParseHandler({ store }),
    createEnrichHandler: ({ enricher, maxChunks, profile, model } = {}) => createEnrichHandler({
      store,
      enricher,
      maxChunks,
      profile,
      model,
    }),
    enqueueJob: (documentId, stage, idempotencyKey) => store.enqueueJob(documentId, stage, idempotencyKey),
    claimNextJob: (options) => store.claimNextJob(options),
    completeJob: (jobId) => store.completeJob(jobId),
    failJob: (jobId, options) => store.failJob(jobId, options),
    getJob: (jobId) => store.getJob(jobId),
    listJobs: (options) => store.listJobs(options),
    search: (query, options) => store.search(query, options),
    getDocument: (documentId) => store.getDocument(documentId),
    purgeDocument: (documentId, options) => store.purgeDocument(documentId, options),
    purgeExpiredDocuments: (options) => store.purgeExpiredDocuments(options),
    readDocumentBytes: (documentId) => store.readDocumentBytes(documentId),
    rejectDocument: (documentId, reason, detail) => store.rejectDocument(documentId, reason, detail),
    listChunks: (documentId) => store.listChunks(documentId),
    getEnrichmentSummary: (documentId) => store.getEnrichmentSummary(documentId),
    listKnowledgeClaims: (documentId, options) => store.listKnowledgeClaims(documentId, options),
    listKnowledgeTags: (documentId, options) => store.listKnowledgeTags(documentId, options),
    listKnowledgeEntities: (documentId, options) => store.listKnowledgeEntities(documentId, options),
    listKnowledgeRelations: (documentId, options) => store.listKnowledgeRelations(documentId, options),
    getChunkKnowledge: (chunkId, options) => store.getChunkKnowledge(chunkId, options),
    registerSynonymGroup: (input) => store.registerSynonymGroup(input),
    upsertSynonymGroup: (input) => store.upsertSynonymGroup(input),
    replaceSynonymGroup: (input) => store.replaceSynonymGroup(input),
    deleteSynonymGroup: (groupId, options) => store.deleteSynonymGroup(groupId, options),
    listSynonymGroups: (options) => store.listSynonymGroups(options),
    listSynonyms: (options) => store.listSynonyms(options),
    getSynonymGroup: (groupId, options) => store.getSynonymGroup(groupId, options),
    expandSynonyms: (query, options) => store.expandSynonyms(query, options),
    expandQuery: (query, options) => store.expandQuery(query, options),
    close: () => store.close(),
  };
  return plugin;
}

/**
 * Team/multi-tenant entry point. The generic factory keeps its legacy default
 * for compatibility, while this named factory makes it impossible to forget
 * the ownerScope read guard when exposing a shared file store.
 */
export function createTeamFilePlugin(options = {}) {
  if (options.requireOwnerScope !== undefined && options.requireOwnerScope !== true) {
    throw new TypeError('createTeamFilePlugin requires requireOwnerScope=true');
  }
  return createFilePlugin({ ...options, requireOwnerScope: true });
}
