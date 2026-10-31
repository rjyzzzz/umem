import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStore } from '../src/index.js';

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'umem-files-job-test-'));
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
    originalName: 'job-fixture.txt',
    text: 'synthetic job lifecycle fixture',
  }).documentId;
  return { root, clock, store, documentId };
}

function dispose(fixture) {
  fixture.store.close();
  rmSync(fixture.root, { recursive: true, force: true });
}

test('enqueueJob is idempotent and rejects conflicting or unknown input', () => {
  const fixture = createFixture();
  const { store, documentId } = fixture;
  try {
    const first = store.enqueueJob(documentId, 'parse', 'idem-1');
    assert.equal(first.status, 'queued');
    assert.equal(first.stage, 'parse');
    assert.equal(first.attempts, 0);
    assert.equal(first.lease_until, null);
    assert.equal(first.error_code, null);
    assert.equal(first.error_json, '{}');

    const replay = store.enqueueJob(documentId, 'parse', 'idem-1');
    assert.equal(replay.id, first.id);
    assert.equal(store.listJobs({ documentId }).length, 1);

    assert.throws(
      () => store.enqueueJob(documentId, 'embed', 'idem-1'),
      (error) => error.code === 'IDEMPOTENCY_KEY_CONFLICT',
    );
    assert.throws(() => store.enqueueJob('missing-document', 'parse', 'idem-2'), /unknown document/);
    assert.throws(() => store.enqueueJob(documentId, '', 'idem-3'), /stage must be a non-empty string/);
    assert.throws(() => store.enqueueJob(documentId, 'parse', ' '), /idempotencyKey must be a non-empty string/);
  } finally {
    dispose(fixture);
  }
});

test('claimNextJob follows enqueue order and only claims queued or expired jobs', () => {
  const fixture = createFixture();
  const { store, clock, documentId } = fixture;
  try {
    clock.value = 1_100;
    const first = store.enqueueJob(documentId, 'parse', 'order-1');
    const second = store.enqueueJob(documentId, 'enrich', 'order-2');
    const third = store.enqueueJob(documentId, 'index', 'order-3');

    const claimed = [];
    for (let index = 0; index < 3; index += 1) {
      const job = store.claimNextJob({ now: 2_000 + index, leaseMs: 10_000 });
      assert.ok(job);
      claimed.push(job.id);
    }
    assert.deepEqual(claimed, [first.id, second.id, third.id]);
    assert.equal(store.claimNextJob({ now: 3_000, leaseMs: 100 }), null);

    const running = store.getJob(first.id);
    assert.equal(running.status, 'running');
    assert.equal(running.attempts, 1);
    assert.equal(running.lease_until, 12_000);

    // A live lease is not stolen.
    assert.equal(store.claimNextJob({ now: 2_050, leaseMs: 100 }), null);
    assert.deepEqual(
      store.listJobs({ documentId }).map((job) => job.id),
      [first.id, second.id, third.id],
    );
  } finally {
    dispose(fixture);
  }
});

test('expired leases are reclaimed and increment attempts', () => {
  const fixture = createFixture();
  const { store, clock, documentId } = fixture;
  try {
    clock.value = 4_000;
    const queued = store.enqueueJob(documentId, 'parse', 'lease-1');
    const firstAttempt = store.claimNextJob({ now: 4_000, leaseMs: 50 });
    assert.equal(firstAttempt.id, queued.id);
    assert.equal(firstAttempt.attempts, 1);
    assert.equal(firstAttempt.lease_until, 4_050);

    assert.equal(store.claimNextJob({ now: 4_049, leaseMs: 50 }), null);
    const retry = store.claimNextJob({ now: 4_050, leaseMs: 75 });
    assert.equal(retry.id, queued.id);
    assert.equal(retry.status, 'running');
    assert.equal(retry.attempts, 2);
    assert.equal(retry.lease_until, 4_125);

    clock.value = 4_100;
    const succeeded = store.completeJob(queued.id);
    assert.equal(succeeded.status, 'succeeded');
    assert.equal(succeeded.attempts, 2);
    assert.equal(succeeded.lease_until, null);
    assert.equal(store.claimNextJob({ now: 9_000, leaseMs: 50 }), null);
  } finally {
    dispose(fixture);
  }
});

test('completeJob and failJob enforce running-only transitions', () => {
  const fixture = createFixture();
  const { store, clock, documentId } = fixture;
  try {
    clock.value = 5_000;
    const success = store.enqueueJob(documentId, 'parse', 'state-success');
    store.claimNextJob({ now: 5_000, leaseMs: 100 });
    const succeeded = store.completeJob(success.id);
    assert.equal(succeeded.status, 'succeeded');
    assert.equal(succeeded.error_code, null);
    assert.equal(succeeded.error_json, '{}');
    assert.equal(store.enqueueJob(documentId, 'parse', 'state-success').status, 'succeeded');
    assert.throws(
      () => store.completeJob(success.id),
      (error) => error.code === 'INVALID_JOB_TRANSITION',
    );

    const failure = store.enqueueJob(documentId, 'parse', 'state-failure');
    store.claimNextJob({ now: 5_100, leaseMs: 100 });
    const failed = store.failJob(failure.id, {
      errorCode: 'PARSE_FAILED',
      detail: { reason: 'synthetic malformed output' },
      retryable: false,
    });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error_code, 'PARSE_FAILED');
    assert.deepEqual(JSON.parse(failed.error_json), { reason: 'synthetic malformed output' });
    assert.equal(failed.lease_until, null);
    assert.throws(
      () => store.completeJob(failure.id),
      (error) => error.code === 'INVALID_JOB_TRANSITION',
    );

    const retryable = store.enqueueJob(documentId, 'parse', 'state-retry');
    store.claimNextJob({ now: 5_200, leaseMs: 100 });
    const requeued = store.failJob(retryable.id, {
      errorCode: 'TEMPORARY_IO',
      detail: { path: 'synthetic' },
      retryable: true,
    });
    assert.equal(requeued.status, 'queued');
    assert.equal(requeued.error_code, 'TEMPORARY_IO');
    const secondAttempt = store.claimNextJob({ now: 5_300, leaseMs: 100 });
    assert.equal(secondAttempt.id, retryable.id);
    assert.equal(secondAttempt.attempts, 2);
    assert.equal(secondAttempt.error_code, null);
    assert.equal(secondAttempt.error_json, '{}');
    const blocked = store.failJob(retryable.id, {
      errorCode: 'NEEDS_MANUAL_REVIEW',
      detail: { reason: 'synthetic review gate' },
      blocked: true,
    });
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.error_code, 'NEEDS_MANUAL_REVIEW');
    assert.throws(
      () => store.completeJob(retryable.id),
      (error) => error.code === 'INVALID_JOB_TRANSITION',
    );
    assert.equal(store.claimNextJob({ now: 6_000, leaseMs: 100 }), null);

    const neverClaimed = store.enqueueJob(documentId, 'parse', 'state-queued');
    assert.throws(
      () => store.failJob(neverClaimed.id, { errorCode: 'X', retryable: false }),
      (error) => error.code === 'INVALID_JOB_TRANSITION',
    );
  } finally {
    dispose(fixture);
  }
});

test('unknown jobs are explicit and listJobs filters without inventing rows', () => {
  const fixture = createFixture();
  const { store, documentId } = fixture;
  try {
    assert.equal(store.getJob('missing-job'), null);
    assert.deepEqual(store.listJobs({ documentId: 'missing-document' }), []);
    assert.throws(() => store.completeJob('missing-job'), /unknown job/);
    assert.throws(() => store.failJob('missing-job', { errorCode: 'X' }), /unknown job/);
    assert.throws(() => store.failJob('missing-job'), /unknown job/);

    const parse = store.enqueueJob(documentId, 'parse', 'filter-1');
    const enrich = store.enqueueJob(documentId, 'enrich', 'filter-2');
    assert.deepEqual(
      store.listJobs({ documentId, stage: 'parse' }).map((job) => job.id),
      [parse.id],
    );
    assert.deepEqual(
      store.listJobs({ documentId, status: 'queued' }).map((job) => job.id),
      [parse.id, enrich.id],
    );
    assert.throws(() => store.listJobs({ status: 'unknown-status' }), /status must be one of/);
  } finally {
    dispose(fixture);
  }
});

test('job lease validation rejects invalid clocks and leases', () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    assert.throws(() => store.claimNextJob({ now: -1 }), /now must be a non-negative integer/);
    assert.throws(() => store.claimNextJob({ now: 1, leaseMs: 0 }), /leaseMs must be a positive integer/);
    assert.throws(() => store.claimNextJob({ now: 1.5, leaseMs: 10 }), /now must be a non-negative integer/);
  } finally {
    dispose(fixture);
  }
});
