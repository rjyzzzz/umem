import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJobRunner, FileStore, HANDLER_NOT_FOUND } from '../src/index.js';

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'umem-files-runner-test-'));
}

function createFixture() {
  const root = tempRoot();
  const clock = { value: 1_000 };
  const store = new FileStore({
    dbPath: join(root, 'files.db'),
    storageRoot: join(root, 'objects'),
    now: () => clock.value,
  });
  const documentId = store.ingestText({
    originalName: 'runner-fixture.txt',
    text: 'synthetic runner fixture',
  }).documentId;
  return { root, clock, store, documentId };
}

function dispose(fixture) {
  fixture.store.close();
  rmSync(fixture.root, { recursive: true, force: true });
}

test('runOnce returns null when there is no eligible job', () => {
  const fixture = createFixture();
  const { store, clock } = fixture;
  try {
    const runner = createJobRunner({
      store,
      handlers: {},
      now: () => clock.value,
      leaseMs: 500,
    });
    assert.equal(runner.runOnce(), null);
  } finally {
    dispose(fixture);
  }
});

test('runOnce claims one job, passes a read-only context, completes it, and returns the handler result', () => {
  const fixture = createFixture();
  const { store, clock, documentId } = fixture;
  try {
    clock.value = 2_000;
    const job = store.enqueueJob(documentId, 'parse', 'runner-success');
    const expected = { normalized: true, blocks: 2 };
    let receivedJob = null;
    let receivedContext = null;

    const runner = createJobRunner({
      store,
      now: () => clock.value,
      leaseMs: 5_000,
      handlers: {
        parse(jobArg, context) {
          receivedJob = jobArg;
          receivedContext = context;
          assert.equal(jobArg.id, job.id);
          assert.equal(jobArg.status, 'running');
          assert.equal(jobArg.stage, 'parse');
          assert.equal(Object.isFrozen(context), true);
          assert.equal(Object.isFrozen(context.read), true);
          assert.equal(context.db, undefined);
          assert.equal(context.store, undefined);
          assert.equal(context.jobId, job.id);
          assert.equal(context.documentId, documentId);
          assert.equal(context.stage, 'parse');
          assert.equal(context.attempts, 1);
          assert.equal(context.now, 2_000);
          assert.equal(context.leaseMs, 5_000);
          assert.equal(context.read.getDocument(documentId).id, documentId);
          assert.throws(() => { context.stage = 'other'; }, TypeError);
          return expected;
        },
      },
    });

    const result = runner.runOnce();
    assert.equal(result, expected);
    assert.equal(receivedJob.id, job.id);
    assert.equal(receivedContext.jobId, job.id);

    const stored = store.getJob(job.id);
    assert.equal(stored.status, 'succeeded');
    assert.equal(stored.attempts, 1);
    assert.equal(stored.lease_until, null);
    assert.equal(stored.error_code, null);
    assert.equal(stored.error_json, '{}');
    assert.equal(runner.runOnce(), null);
  } finally {
    dispose(fixture);
  }
});

test('a missing stage handler blocks the job with HANDLER_NOT_FOUND', () => {
  const fixture = createFixture();
  const { store, clock, documentId } = fixture;
  try {
    clock.value = 3_000;
    const job = store.enqueueJob(documentId, 'parse', 'runner-missing-handler');
    const runner = createJobRunner({
      store,
      now: () => clock.value,
      leaseMs: 1_000,
      handlers: {
        enrich() {
          throw new Error('must not run');
        },
      },
    });

    const outcome = runner.runOnce();
    assert.equal(outcome.id, job.id);
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.attempts, 1);
    assert.equal(outcome.lease_until, null);
    assert.equal(outcome.error_code, HANDLER_NOT_FOUND);
    assert.deepEqual(JSON.parse(outcome.error_json), { stage: 'parse' });
    assert.equal(runner.runOnce(), null);
    assert.equal(store.getJob(job.id).status, 'blocked');
  } finally {
    dispose(fixture);
  }
});

test('a retryable handler failure requeues the job and the next run succeeds', () => {
  const fixture = createFixture();
  const { store, clock, documentId } = fixture;
  try {
    clock.value = 4_000;
    const job = store.enqueueJob(documentId, 'parse', 'runner-retryable');
    let calls = 0;
    const runner = createJobRunner({
      store,
      now: () => clock.value,
      leaseMs: 250,
      handlers: {
        parse(jobArg, context) {
          calls += 1;
          if (calls === 1) {
            const error = new Error('synthetic temporary failure');
            error.code = 'TEMPORARY_IO';
            error.retryable = true;
            error.detail = { reason: 'synthetic transient', path: 'synthetic/path' };
            throw error;
          }
          return { retried: true, call: calls, documentId: context.documentId };
        },
      },
    });

    const first = runner.runOnce();
    assert.equal(first.id, job.id);
    assert.equal(first.status, 'queued');
    assert.equal(first.attempts, 1);
    assert.equal(first.lease_until, null);
    assert.equal(first.error_code, 'TEMPORARY_IO');
    assert.deepEqual(
      JSON.parse(first.error_json),
      { reason: 'synthetic transient', path: 'synthetic/path' },
    );

    clock.value = 4_100;
    const second = runner.runOnce();
    assert.deepEqual(second, { retried: true, call: 2, documentId });
    const stored = store.getJob(job.id);
    assert.equal(stored.status, 'succeeded');
    assert.equal(stored.attempts, 2);
    assert.equal(stored.lease_until, null);
    assert.equal(stored.error_code, null);
    assert.equal(stored.error_json, '{}');
    assert.equal(runner.runOnce(), null);
  } finally {
    dispose(fixture);
  }
});

test('handler descriptors supply defaults and registerHandler can replace a stage', () => {
  const fixture = createFixture();
  const { store, clock, documentId } = fixture;
  try {
    clock.value = 4_500;
    const job = store.enqueueJob(documentId, 'parse', 'runner-descriptor');
    const runner = createJobRunner({
      store,
      now: () => clock.value,
      leaseMs: 250,
      handlers: {
        parse: {
          handle() {
            const error = new Error('synthetic descriptor failure');
            error.code = 'TEMPORARY_HANDLER';
            throw error;
          },
          retryable: true,
        },
      },
    });

    const first = runner.runOnce();
    assert.equal(first.status, 'queued');
    assert.equal(first.error_code, 'TEMPORARY_HANDLER');
    assert.deepEqual(JSON.parse(first.error_json), {});

    runner.registerHandler('parse', { handle: () => 'replacement-result' });
    clock.value = 4_600;
    assert.equal(runner.runOnce(), 'replacement-result');
    assert.equal(store.getJob(job.id).status, 'succeeded');
  } finally {
    dispose(fixture);
  }
});

test('a permanent handler failure records only the machine code and safe detail', () => {
  const fixture = createFixture();
  const { store, clock, documentId } = fixture;
  try {
    clock.value = 5_000;
    const body = 'SYNTHETIC RAW FILE BODY THAT MUST NOT BE PERSISTED';
    const job = store.enqueueJob(documentId, 'parse', 'runner-permanent');
    const runner = createJobRunner({
      store,
      now: () => clock.value,
      leaseMs: 250,
      handlers: {
        parse() {
          const error = new Error(body);
          error.code = 'PARSE_FAILED';
          error.retryable = false;
          error.detail = {
            reason: 'synthetic malformed output',
            text: body,
            message: body,
            nested: { content: body, note: 'synthetic-kept' },
          };
          throw error;
        },
      },
    });

    const outcome = runner.runOnce();
    assert.equal(outcome.id, job.id);
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.attempts, 1);
    assert.equal(outcome.error_code, 'PARSE_FAILED');
    assert.deepEqual(
      JSON.parse(outcome.error_json),
      { reason: 'synthetic malformed output', nested: { note: 'synthetic-kept' } },
    );
    assert.equal(outcome.error_json.includes(body), false);
    assert.equal(JSON.parse(outcome.error_json).message, undefined);
    assert.equal(runner.runOnce(), null);
    assert.equal(store.getJob(job.id).status, 'failed');
  } finally {
    dispose(fixture);
  }
});

test('a blocked handler failure wins over retryable and stops further claims', () => {
  const fixture = createFixture();
  const { store, clock, documentId } = fixture;
  try {
    clock.value = 6_000;
    const job = store.enqueueJob(documentId, 'parse', 'runner-blocked');
    const runner = createJobRunner({
      store,
      now: () => clock.value,
      leaseMs: 250,
      handlers: {
        parse() {
          const error = new Error('synthetic review gate');
          error.code = 'NEEDS_MANUAL_REVIEW';
          error.retryable = true;
          error.blocked = true;
          error.detail = { reason: 'synthetic review gate' };
          throw error;
        },
      },
    });

    const outcome = runner.runOnce();
    assert.equal(outcome.id, job.id);
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.error_code, 'NEEDS_MANUAL_REVIEW');
    assert.deepEqual(JSON.parse(outcome.error_json), { reason: 'synthetic review gate' });
    assert.equal(runner.runOnce(), null);
    assert.equal(store.getJob(job.id).status, 'blocked');
  } finally {
    dispose(fixture);
  }
});

test('runOnce returns primitive and undefined handler values verbatim', () => {
  const fixture = createFixture();
  const { store, clock, documentId } = fixture;
  try {
    clock.value = 7_000;
    const first = store.enqueueJob(documentId, 'parse', 'runner-return-primitive');
    const second = store.enqueueJob(documentId, 'enrich', 'runner-return-undefined');
    const runner = createJobRunner({
      store,
      now: () => clock.value,
      leaseMs: 250,
      handlers: {
        parse: () => 'sentinel-result',
        enrich: () => undefined,
      },
    });

    assert.equal(runner.runOnce(), 'sentinel-result');
    assert.equal(runner.runOnce(), undefined);
    assert.equal(store.getJob(first.id).status, 'succeeded');
    assert.equal(store.getJob(second.id).status, 'succeeded');
  } finally {
    dispose(fixture);
  }
});

test('an async handler is awaited and uses the same success/failure policy', async () => {
  const fixture = createFixture();
  const { store, clock, documentId } = fixture;
  try {
    clock.value = 8_000;
    const success = store.enqueueJob(documentId, 'parse', 'runner-async-success');
    const failure = store.enqueueJob(documentId, 'enrich', 'runner-async-failure');
    const runner = createJobRunner({
      store,
      now: () => clock.value,
      leaseMs: 250,
      handlers: {
        async parse(jobArg, context) {
          await Promise.resolve();
          return { async: true, id: jobArg.id, documentId: context.documentId };
        },
        async enrich() {
          await Promise.resolve();
          const error = new Error('synthetic async failure');
          error.code = 'ENRICH_FAILED';
          error.detail = { reason: 'synthetic async failure' };
          throw error;
        },
      },
    });

    const successResult = await runner.runOnce();
    assert.deepEqual(successResult, { async: true, id: success.id, documentId });
    assert.equal(store.getJob(success.id).status, 'succeeded');

    const failureOutcome = await runner.runOnce();
    assert.equal(failureOutcome.id, failure.id);
    assert.equal(failureOutcome.status, 'failed');
    assert.equal(failureOutcome.error_code, 'ENRICH_FAILED');
    assert.equal(store.getJob(failure.id).status, 'failed');
  } finally {
    dispose(fixture);
  }
});

test('invalid handler registration and invalid runner options are rejected', () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    assert.throws(
      () => createJobRunner({ store: null, handlers: {} }),
      /store is required/,
    );
    assert.throws(
      () => createJobRunner({ store, handlers: [] }),
      /handlers must be an object or Map/,
    );
    assert.throws(
      () => createJobRunner({ store, handlers: { parse: 42 } }),
      /function or an object descriptor/,
    );
    assert.throws(
      () => createJobRunner({ store, handlers: { parse: { retryable: true } } }),
      /must provide a function handle/,
    );
    assert.throws(
      () => createJobRunner({ store, handlers: { parse: { handle() {}, retryable: 'yes' } } }),
      /non-boolean retryable/,
    );
    assert.throws(
      () => createJobRunner({ store, handlers: { parse: { handle() {}, blocked: 'no' } } }),
      /non-boolean blocked/,
    );
    assert.throws(
      () => createJobRunner({ store, handlers: { parse: { handle() {}, errorCode: 'not a code' } } }),
      /invalid errorCode/,
    );
    assert.throws(
      () => createJobRunner({ store, handlers: { ' ': () => undefined } }),
      /non-empty string/,
    );
    assert.throws(
      () => createJobRunner({ store, handlers: {}, leaseMs: 0 }),
      /leaseMs must be a positive integer/,
    );
    assert.throws(
      () => createJobRunner({ store, handlers: {}, now: 'later' }),
      /now must be a function or a non-negative integer/,
    );

    const runner = createJobRunner({ store, handlers: {} });
    assert.throws(() => runner.registerHandler('parse', null), /function or an object descriptor/);
    assert.equal(runner.hasHandler('parse'), false);
    assert.equal(runner.getHandler('parse'), null);
    runner.registerHandler('parse', () => 'registered');
    assert.equal(runner.hasHandler('parse'), true);
    assert.deepEqual(runner.listStages(), ['parse']);
  } finally {
    dispose(fixture);
  }
});
