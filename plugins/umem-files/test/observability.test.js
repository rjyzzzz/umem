import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStore, createFilePlugin } from '../src/index.js';

const SUMMARY_KEYS = [
  'documentId',
  'failed',
  'failedChunkIds',
  'needsReview',
  'pending',
  'succeeded',
  'total',
];

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'umem-files-observability-test-'));
}

function createStore(root) {
  return new FileStore({
    dbPath: join(root, 'files.db'),
    storageRoot: join(root, 'objects'),
    now: () => 1_000,
  });
}

function setStatus(store, chunk, status) {
  store.updateEnrichment(
    chunk.id,
    status === 'failed' ? { errorCode: 'ENRICH_FAILED' } : { summary: `synthetic ${status}` },
    { status },
  );
}

test('a document whose chunks are all pending reports only pending counts', () => {
  const root = tempRoot();
  const store = createStore(root);
  try {
    const ingested = store.ingestText({
      originalName: 'synthetic-pending.txt',
      text: 'S'.repeat(5_000),
    });
    const chunks = store.listChunks(ingested.documentId);
    assert.ok(chunks.length >= 1);
    assert.ok(chunks.every((chunk) => chunk.enrichment_status === 'pending'));

    const summary = store.getEnrichmentSummary(ingested.documentId);
    assert.deepEqual(summary, {
      documentId: ingested.documentId,
      total: chunks.length,
      pending: chunks.length,
      succeeded: 0,
      failed: 0,
      needsReview: 0,
      failedChunkIds: [],
    });
    assert.deepEqual(Object.keys(summary).sort(), SUMMARY_KEYS);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('partial success/failure reports stable counts and failed ids without chunk text', () => {
  const root = tempRoot();
  const store = createStore(root);
  try {
    const marker = 'SYNTHETIC_BODY_MARKER_MUST_NOT_LEAK';
    const ingested = store.ingestText({
      originalName: 'synthetic-partial.txt',
      text: `${marker}\n${'A'.repeat(12_500)}`,
    });
    const chunks = store.listChunks(ingested.documentId);
    assert.ok(chunks.length >= 5);

    const assigned = ['succeeded', 'failed', 'pending', 'needs_review', 'failed'];
    for (let index = assigned.length - 1; index >= 0; index -= 1) {
      setStatus(store, chunks[index], assigned[index]);
    }

    const summary = store.getEnrichmentSummary(ingested.documentId);
    assert.deepEqual(summary, {
      documentId: ingested.documentId,
      total: chunks.length,
      pending: chunks.length - 4,
      succeeded: 1,
      failed: 2,
      needsReview: 1,
      failedChunkIds: [chunks[1].id, chunks[4].id],
    });
    assert.deepEqual(Object.keys(summary).sort(), SUMMARY_KEYS);
    assert.equal(JSON.stringify(summary).includes(marker), false);
    assert.equal(JSON.stringify(summary).includes(chunks[0].text), false);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('unknown documents throw and a known document without chunks reports zeros', () => {
  const root = tempRoot();
  const files = createFilePlugin({
    dbPath: join(root, 'files.db'),
    storageRoot: join(root, 'objects'),
  });
  try {
    assert.equal(typeof files.getEnrichmentSummary, 'function');
    assert.throws(
      () => files.getEnrichmentSummary('missing-synthetic-document'),
      (error) => {
        assert.equal(error.code, 'DOCUMENT_NOT_FOUND');
        assert.match(error.message, /unknown document: missing-synthetic-document/);
        return true;
      },
    );

    const received = files.receiveBytes({
      bytes: Buffer.from('synthetic document with no chunks yet', 'utf8'),
      originalName: 'synthetic-no-chunks.txt',
    });
    assert.equal(received.status, 'received');
    assert.deepEqual(files.getEnrichmentSummary(received.documentId), {
      documentId: received.documentId,
      total: 0,
      pending: 0,
      succeeded: 0,
      failed: 0,
      needsReview: 0,
      failedChunkIds: [],
    });
  } finally {
    files.close();
    rmSync(root, { recursive: true, force: true });
  }
});
