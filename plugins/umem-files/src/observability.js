const STATUS_FIELDS = Object.freeze({
  pending: 'pending',
  succeeded: 'succeeded',
  failed: 'failed',
  needs_review: 'needsReview',
});

function compareFailedChunks(left, right) {
  const leftOrdinal = Number.isInteger(left.ordinal) ? left.ordinal : Number.MAX_SAFE_INTEGER;
  const rightOrdinal = Number.isInteger(right.ordinal) ? right.ordinal : Number.MAX_SAFE_INTEGER;
  if (leftOrdinal !== rightOrdinal) return leftOrdinal - rightOrdinal;
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

/**
 * Build a deterministic, read-only enrichment summary from the minimal chunk
 * rows `{ id, ordinal, enrichment_status }`.
 *
 * `total` counts every chunk in the document. `pending`, `succeeded`, `failed`,
 * and `needsReview` count only those four named statuses; the schema's `skipped`
 * state is intentionally outside the named buckets. `failedChunkIds` contains
 * ids only (never chunk text) and is ordered by chunk ordinal, then id.
 */
export function summarizeEnrichment(documentId, rows) {
  if (typeof documentId !== 'string' || documentId.length === 0) {
    throw new TypeError('documentId must be a non-empty string');
  }
  if (!Array.isArray(rows)) throw new TypeError('rows must be an array');

  const summary = {
    documentId,
    total: rows.length,
    pending: 0,
    succeeded: 0,
    failed: 0,
    needsReview: 0,
    failedChunkIds: [],
  };
  const failedRows = [];

  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || row.id.length === 0) {
      throw new TypeError('chunk row id must be a non-empty string');
    }
    const field = Object.hasOwn(STATUS_FIELDS, row.enrichment_status)
      ? STATUS_FIELDS[row.enrichment_status]
      : null;
    if (field) summary[field] += 1;
    if (row.enrichment_status === 'failed') {
      failedRows.push({ id: row.id, ordinal: row.ordinal });
    }
  }

  failedRows.sort(compareFailedChunks);
  summary.failedChunkIds = failedRows.map((row) => row.id);
  return summary;
}
