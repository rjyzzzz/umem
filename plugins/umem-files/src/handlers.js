import { validateParserResult } from './parsers.js';
import { validateEnrichment } from './qwen.js';

const MACHINE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const ENRICH_FAILED = 'ENRICH_FAILED';

function handlerError(code, {
  detail = {},
  blocked = false,
  retryable = false,
  cause,
  message = 'file stage handler failed',
} = {}) {
  if (!MACHINE_CODE.test(String(code))) {
    throw new TypeError(`file handler error code must be a machine code: ${code}`);
  }
  const error = new Error(message);
  error.code = code;
  error.detail = detail;
  if (blocked) error.blocked = true;
  if (retryable) error.retryable = true;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function assertStore(store) {
  if (!store || typeof store !== 'object') {
    throw new TypeError('store is required');
  }
  for (const method of ['getDocument', 'readDocumentBytes', 'commitParsedDocument', 'rejectDocument']) {
    if (typeof store[method] !== 'function') {
      throw new TypeError(`store.${method} must be a function`);
    }
  }
  if (!store.parsers || typeof store.parsers.resolveEntry !== 'function') {
    throw new TypeError('store.parsers.resolveEntry must be a function');
  }
}

function assertEnrichStore(store) {
  if (!store || typeof store !== 'object') {
    throw new TypeError('store is required');
  }
  for (const method of ['getDocument', 'listChunks', 'updateEnrichment']) {
    if (typeof store[method] !== 'function') {
      throw new TypeError(`store.${method} must be a function`);
    }
  }
}

function assertEnricher(enricher) {
  if (typeof enricher !== 'function') {
    throw new TypeError('enricher must be a function');
  }
}

function normalizeMaxChunks(maxChunks) {
  if (maxChunks === undefined) return null;
  if (!Number.isInteger(maxChunks) || maxChunks <= 0) {
    throw new TypeError('maxChunks must be a positive integer');
  }
  return maxChunks;
}

function resolveDocument(store, job, context) {
  const documentId = job?.document_id ?? context?.documentId;
  if (typeof documentId !== 'string' || documentId.length === 0) {
    throw handlerError('DOCUMENT_NOT_FOUND', { blocked: true });
  }
  const read = context?.read;
  const document = read && typeof read.getDocument === 'function'
    ? read.getDocument(documentId)
    : store.getDocument(documentId);
  if (!document) {
    throw handlerError('DOCUMENT_NOT_FOUND', { detail: { documentId }, blocked: true });
  }
  return { documentId, document };
}

function resolveCommittedDocument(store, job, context) {
  const { documentId, document } = resolveDocument(store, job, context);
  if (document.status !== 'committed') {
    throw handlerError('DOCUMENT_NOT_READY', {
      detail: { documentId, status: document.status },
      blocked: true,
    });
  }
  return { documentId, document };
}

/**
 * Create the `parse` stage handler.
 *
 * The handler reads the original bytes through `store.readDocumentBytes`, resolves
 * the parser from the store's current registry, awaits the parser result, validates
 * it, and commits it through `store.commitParsedDocument`. It returns the commit
 * summary (artifact id, block count, chunk count) so the runner can hand it back to
 * the caller.
 *
 * The handler is async so adapters backed by an async API (for example PDF.js) do
 * not block the event loop. Synchronous parser functions still work unchanged: an
 * awaited non-promise value is used directly. `createJobRunner` already detects a
 * thenable handler result and completes or fails the job in that promise chain.
 *
 * Error details contain only document metadata. Parser messages, stacks, and raw
 * file bytes are never copied into the persisted job detail.
 */
export function createParseHandler({ store } = {}) {
  assertStore(store);

  return async function parseHandler(job, context) {
    const { documentId, document } = resolveDocument(store, job, context);

    // Re-running a parse job against an already committed document must not
    // create another artifact version or duplicate search rows.
    if (document.status === 'committed') {
      return { documentId, status: 'committed', deduped: true };
    }

    let parserEntry;
    try {
      parserEntry = store.parsers.resolveEntry({
        mime: document.mime,
        fileName: document.original_name,
      });
    } catch (error) {
      throw handlerError('PARSER_REGISTRY_FAILED', {
        detail: { documentId, mime: document.mime },
        cause: error,
      });
    }

    if (!parserEntry) {
      try {
        store.rejectDocument(documentId, 'UNSUPPORTED_PARSER', { mime: document.mime });
      } catch (error) {
        throw handlerError('DOCUMENT_REJECT_FAILED', {
          detail: { documentId, mime: document.mime },
          blocked: true,
          cause: error,
        });
      }
      throw handlerError('UNSUPPORTED_PARSER', {
        detail: { documentId, mime: document.mime },
        blocked: true,
      });
    }

    let bytes;
    try {
      bytes = store.readDocumentBytes(documentId);
    } catch (error) {
      throw handlerError('OBJECT_READ_FAILED', {
        detail: { documentId, mime: document.mime },
        blocked: true,
        cause: error,
      });
    }

    let parsed;
    try {
      parsed = await parserEntry.parse({
        bytes,
        fileName: document.original_name,
        mime: document.mime,
        documentId,
      });
      validateParserResult(parsed);
    } catch (error) {
      throw handlerError('PARSER_FAILED', {
        detail: { documentId, mime: document.mime, parserName: parserEntry.name },
        cause: error,
      });
    }

    try {
      return store.commitParsedDocument(documentId, {
        ...parsed,
        parserName: parsed.parserName ?? parserEntry.name,
        parserVersion: parsed.parserVersion ?? parserEntry.version,
      }, {
        kind: 'normalized',
        parserName: parserEntry.name,
        parserVersion: parserEntry.version,
      });
    } catch (error) {
      throw handlerError('PARSE_COMMIT_FAILED', {
        detail: { documentId, mime: document.mime, parserName: parserEntry.name },
        cause: error,
      });
    }
  };
}

function markChunkFailed(store, chunkId) {
  try {
    store.updateEnrichment(chunkId, { errorCode: ENRICH_FAILED }, { status: 'failed' });
  } catch {
    // The job still fails with ENRICH_FAILED. A chunk whose failed marker could
    // not be written stays pending and can be retried by a later enrich job.
  }
}

/**
 * Create the `enrich` stage handler.
 *
 * The handler only enriches an already committed document. It selects chunks whose
 * `enrichment_status` is `pending`, optionally caps the batch with `maxChunks`, and
 * calls the injected async `enricher` once per chunk. The enricher receives a small
 * data object `{ text, locator, documentId, chunkId }` and never the store, SQLite
 * handle, or a raw object path.
 *
 * Returned enrichment is validated against the chunk text before it is written:
 * every fact evidence value must be an exact source substring. Valid results are
 * stored with `enrichment_status = 'succeeded'`. A throwing enricher or invalid
 * result marks the chunk `failed` and fails the job with the machine code
 * `ENRICH_FAILED`; persisted detail contains ids/counts only, never the chunk text
 * or the underlying error message.
 *
 * Re-running after all chunks succeeded selects nothing and returns
 * `{ documentId, processed: 0, succeeded: 0, failed: 0 }`, so it does not call the
 * enricher again.
 *
 * Optional `profile` (a string or `{ profile|name, model }`) and `model` values are
 * passed through to `store.updateEnrichment` for the P0 knowledge projection. They
 * never change validation or the enricher input.
 */
export function createEnrichHandler({ store, enricher, maxChunks, profile, model } = {}) {
  assertEnrichStore(store);
  assertEnricher(enricher);
  const limit = normalizeMaxChunks(maxChunks);

  return async function enrichHandler(job, context) {
    const { documentId } = resolveCommittedDocument(store, job, context);

    let chunks;
    try {
      chunks = store.listChunks(documentId);
    } catch (error) {
      throw handlerError(ENRICH_FAILED, {
        detail: { documentId, reason: 'CHUNK_READ_FAILED' },
        cause: error,
      });
    }

    const pending = chunks.filter((chunk) => chunk.enrichment_status === 'pending');
    const selected = limit === null ? pending : pending.slice(0, limit);
    if (selected.length === 0) {
      return { documentId, processed: 0, succeeded: 0, failed: 0 };
    }

    let processed = 0;
    let succeeded = 0;

    for (const chunk of selected) {
      processed += 1;

      let value;
      try {
        value = await enricher({
          text: chunk.text,
          locator: chunk.locator,
          documentId,
          chunkId: chunk.id,
        });
      } catch {
        markChunkFailed(store, chunk.id);
        throw handlerError(ENRICH_FAILED, {
          detail: {
            documentId,
            chunkId: chunk.id,
            processed,
            succeeded,
            failed: 1,
          },
        });
      }

      let enrichment;
      try {
        enrichment = validateEnrichment(value, chunk.text);
        store.updateEnrichment(chunk.id, enrichment, {
          status: 'succeeded',
          profile,
          model,
        });
      } catch {
        markChunkFailed(store, chunk.id);
        throw handlerError(ENRICH_FAILED, {
          detail: {
            documentId,
            chunkId: chunk.id,
            processed,
            succeeded,
            failed: 1,
          },
        });
      }

      succeeded += 1;
    }

    return { documentId, processed, succeeded, failed: 0 };
  };
}
