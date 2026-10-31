import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileStore,
  createEnrichHandler,
  createFilePlugin,
  createJobRunner,
  createParseHandler,
} from '../src/index.js';

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'umem-files-enrich-test-'));
}

function createFixture(options = {}) {
  const root = tempRoot();
  const clock = { value: 1_000 };
  const store = new FileStore({
    dbPath: join(root, 'files.db'),
    storageRoot: join(root, 'objects'),
    now: () => clock.value,
    ...options,
  });
  return { root, clock, store };
}

function dispose(fixture) {
  fixture.store.close();
  rmSync(fixture.root, { recursive: true, force: true });
}

async function receiveAndParse(fixture, text, originalName = 'synthetic-enrich.txt') {
  const { store, clock } = fixture;
  const received = store.receiveBytes({
    bytes: Buffer.from(text, 'utf8'),
    originalName,
    ownerScope: 'lab',
  });
  assert.equal(received.status, 'received');

  clock.value += 100;
  store.enqueueJob(received.documentId, 'parse', `parse:${received.documentId}`);
  const runner = createJobRunner({
    store,
    now: () => clock.value,
    leaseMs: 5_000,
    handlers: { parse: createParseHandler({ store }) },
  });
  const outcome = await runner.runOnce();
  assert.equal(outcome.status, 'committed');
  assert.equal(outcome.documentId, received.documentId);
  return { documentId: received.documentId, parseOutcome: outcome };
}

async function runEnrich(fixture, documentId, enricher, options = {}) {
  const { store, clock } = fixture;
  clock.value += 100;
  const job = store.enqueueJob(
    documentId,
    'enrich',
    options.idempotencyKey ?? `enrich:${documentId}:${clock.value}`,
  );
  const runner = createJobRunner({
    store,
    now: () => clock.value,
    leaseMs: 5_000,
    handlers: {
      enrich: createEnrichHandler({ store, enricher, maxChunks: options.maxChunks }),
    },
  });
  return { job, outcome: await runner.runOnce() };
}

test('enrich writes validated summary, tags, facts, and evidence back to each chunk', async () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    const text = [
      'Synthetic policy alpha paragraph for offline enrichment tests.',
      'Synthetic policy beta paragraph. No real document is read.',
    ].join('\n');
    const { documentId } = await receiveAndParse(fixture, text);
    const snapshot = store.listChunks(documentId);
    assert.ok(snapshot.length >= 1);

    const calls = [];
    const enricher = async (input) => {
      calls.push(input);
      assert.deepEqual(
        Object.keys(input).sort(),
        ['chunkId', 'documentId', 'locator', 'text'],
      );
      assert.equal(input.documentId, documentId);
      assert.equal(input.store, undefined);
      assert.equal(input.db, undefined);
      assert.equal(input.chunk, undefined);
      assert.equal(input.document, undefined);
      return {
        summary: `synthetic summary ${input.chunkId}`,
        tags: ['synthetic', 'offline', 42],
        facts: [
          {
            text: 'synthetic fact',
            evidence: input.text.slice(0, 12),
            confidence: 0.8,
          },
        ],
        extra: 'not persisted',
      };
    };

    const { job, outcome } = await runEnrich(fixture, documentId, enricher);
    assert.deepEqual(outcome, {
      documentId,
      processed: snapshot.length,
      succeeded: snapshot.length,
      failed: 0,
    });
    assert.equal(calls.length, snapshot.length);
    calls.forEach((input, index) => {
      assert.equal(input.text, snapshot[index].text);
      assert.deepEqual(input.locator, snapshot[index].locator);
      assert.equal(input.chunkId, snapshot[index].id);
    });

    const updated = store.listChunks(documentId);
    for (const chunk of updated) {
      assert.equal(chunk.enrichment_status, 'succeeded');
      assert.match(chunk.enrichment.summary, /^synthetic summary /);
      assert.deepEqual(chunk.enrichment.tags, ['synthetic', 'offline']);
      assert.equal(chunk.enrichment.facts.length, 1);
      assert.equal(chunk.enrichment.facts[0].text, 'synthetic fact');
      assert.equal(chunk.enrichment.facts[0].evidence, chunk.text.slice(0, 12));
      assert.equal(chunk.enrichment.facts[0].confidence, 0.8);
      assert.equal(chunk.enrichment.extra, undefined);
    }

    const storedJob = store.getJob(job.id);
    assert.equal(storedJob.status, 'succeeded');
    assert.equal(storedJob.error_code, null);
    assert.equal(storedJob.error_json, '{}');
  } finally {
    dispose(fixture);
  }
});

test('invalid evidence marks the chunk failed and keeps source text out of job errors', async () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    const body = 'SYNTHETIC SOURCE BODY THAT MUST NOT BE COPIED INTO JOB ERROR';
    const { documentId } = await receiveAndParse(fixture, body);
    const enricher = async ({ text }) => ({
      summary: 'invalid synthetic enrichment',
      tags: [],
      facts: [
        {
          text: 'unsupported synthetic fact',
          evidence: `${text} is not an exact source substring`,
        },
      ],
    });

    const { job, outcome } = await runEnrich(fixture, documentId, enricher);
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.error_code, 'ENRICH_FAILED');
    assert.equal(outcome.error_json.includes(body), false);
    assert.equal(outcome.error_json.includes('unsupported synthetic fact'), false);

    const detail = JSON.parse(outcome.error_json);
    assert.equal(detail.documentId, documentId);
    assert.equal(detail.processed, 1);
    assert.equal(detail.succeeded, 0);
    assert.equal(detail.failed, 1);
    assert.equal(detail.message, undefined);
    assert.equal(detail.text, undefined);
    assert.equal(detail.content, undefined);

    const [chunk] = store.listChunks(documentId);
    assert.equal(chunk.enrichment_status, 'failed');
    assert.deepEqual(chunk.enrichment, { errorCode: 'ENRICH_FAILED' });
    assert.equal(store.getJob(job.id).status, 'failed');
    assert.equal(store.getJob(job.id).error_code, 'ENRICH_FAILED');
  } finally {
    dispose(fixture);
  }
});

test('a throwing enricher marks the chunk failed without persisting its message or text', async () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    const body = 'SYNTHETIC ENRICHER BODY THAT MUST STAY OUT OF JOB DETAIL';
    const { documentId } = await receiveAndParse(fixture, body);
    const enricher = async ({ text }) => {
      const error = new Error(`synthetic enricher failure: ${text}`);
      error.code = 'ENRICHER_CRASH';
      error.detail = {
        reason: text,
        text,
        content: text,
        message: text,
        chunkId: 'synthetic-chunk-id',
      };
      throw error;
    };

    const { job, outcome } = await runEnrich(fixture, documentId, enricher);
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.error_code, 'ENRICH_FAILED');
    assert.equal(outcome.error_json.includes(body), false);
    assert.equal(outcome.error_json.includes('synthetic enricher failure'), false);

    const detail = JSON.parse(outcome.error_json);
    assert.equal(detail.documentId, documentId);
    assert.equal(detail.failed, 1);
    assert.equal(detail.reason, undefined);
    assert.equal(detail.message, undefined);
    assert.equal(detail.text, undefined);
    assert.equal(detail.content, undefined);

    const [chunk] = store.listChunks(documentId);
    assert.equal(chunk.enrichment_status, 'failed');
    assert.equal(store.getJob(job.id).status, 'failed');
    assert.equal(store.getJob(job.id).error_code, 'ENRICH_FAILED');
  } finally {
    dispose(fixture);
  }
});

test('enrich blocks a document that has not been committed', async () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    const received = store.receiveBytes({
      bytes: Buffer.from('synthetic uncommitted enrichment document', 'utf8'),
      originalName: 'uncommitted.txt',
    });
    assert.equal(received.status, 'received');

    let calls = 0;
    const enricher = async () => {
      calls += 1;
      return { summary: 'must not run', tags: [], facts: [] };
    };

    const { job, outcome } = await runEnrich(fixture, received.documentId, enricher);
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.error_code, 'DOCUMENT_NOT_READY');
    assert.deepEqual(JSON.parse(outcome.error_json), {
      documentId: received.documentId,
      status: 'received',
    });
    assert.equal(calls, 0);
    assert.deepEqual(store.listChunks(received.documentId), []);
    assert.equal(store.getJob(job.id).status, 'blocked');
  } finally {
    dispose(fixture);
  }
});

test('re-running enrich with no pending chunks is idempotent and does not call the enricher', async () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    const { documentId } = await receiveAndParse(
      fixture,
      'Synthetic idempotent enrichment document for offline tests.',
    );
    let calls = 0;
    const enricher = async ({ text }) => {
      calls += 1;
      return {
        summary: 'synthetic summary',
        tags: ['synthetic'],
        facts: [{ text: 'synthetic fact', evidence: text.slice(0, 8) }],
      };
    };

    const first = await runEnrich(fixture, documentId, enricher);
    assert.equal(first.outcome.succeeded, 1);
    assert.equal(calls, 1);
    const before = store.listChunks(documentId);

    const second = await runEnrich(fixture, documentId, enricher, {
      idempotencyKey: `enrich:again:${documentId}`,
    });
    assert.deepEqual(second.outcome, {
      documentId,
      processed: 0,
      succeeded: 0,
      failed: 0,
    });
    assert.equal(calls, 1);
    assert.deepEqual(store.listChunks(documentId), before);
    assert.equal(store.getJob(second.job.id).status, 'succeeded');
  } finally {
    dispose(fixture);
  }
});

test('maxChunks caps pending chunks per run and leaves the rest pending', async () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    const ingested = store.ingestText({
      originalName: 'long-synthetic.txt',
      text: 'S'.repeat(5_000),
    });
    assert.equal(ingested.chunkCount, 3);

    let calls = 0;
    const enricher = async ({ text }) => {
      calls += 1;
      return {
        summary: 'synthetic summary',
        tags: [],
        facts: [{ text: 'synthetic fact', evidence: text.slice(0, 4) }],
      };
    };

    const first = await runEnrich(fixture, ingested.documentId, enricher, { maxChunks: 1 });
    assert.deepEqual(first.outcome, {
      documentId: ingested.documentId,
      processed: 1,
      succeeded: 1,
      failed: 0,
    });
    assert.equal(calls, 1);
    assert.deepEqual(
      store.listChunks(ingested.documentId).map((chunk) => chunk.enrichment_status),
      ['succeeded', 'pending', 'pending'],
    );

    const second = await runEnrich(fixture, ingested.documentId, enricher, {
      maxChunks: 2,
      idempotencyKey: `enrich:rest:${ingested.documentId}`,
    });
    assert.deepEqual(second.outcome, {
      documentId: ingested.documentId,
      processed: 2,
      succeeded: 2,
      failed: 0,
    });
    assert.equal(calls, 3);
    assert.deepEqual(
      store.listChunks(ingested.documentId).map((chunk) => chunk.enrichment_status),
      ['succeeded', 'succeeded', 'succeeded'],
    );
  } finally {
    dispose(fixture);
  }
});

test('createFilePlugin exposes a model-free enrich handler wrapper and validates options', () => {
  const root = tempRoot();
  const files = createFilePlugin({
    dbPath: join(root, 'files.db'),
    storageRoot: join(root, 'objects'),
  });
  try {
    assert.equal(typeof files.createEnrichHandler, 'function');
    const enricher = async () => ({ summary: '', tags: [], facts: [] });
    assert.equal(typeof files.createEnrichHandler({ enricher }), 'function');

    assert.throws(
      () => createEnrichHandler({ store: files.store, enricher: null }),
      /enricher must be a function/,
    );
    assert.throws(
      () => createEnrichHandler({ store: files.store, enricher, maxChunks: 0 }),
      /maxChunks must be a positive integer/,
    );
    assert.throws(
      () => createEnrichHandler({ store: null, enricher }),
      /store is required/,
    );
    assert.throws(
      () => createEnrichHandler({
        store: { getDocument() {}, listChunks() {}, updateEnrichment() {} },
        enricher,
        maxChunks: 1.5,
      }),
      /maxChunks must be a positive integer/,
    );
  } finally {
    files.close();
    rmSync(root, { recursive: true, force: true });
  }
});
