import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileStore,
  createJobRunner,
  createParseHandler,
} from '../src/index.js';

const SYNTHETIC_PDF_BYTES = Buffer.from(
  '%PDF-1.4\n% synthetic offline test document\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n',
  'ascii',
);

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'umem-files-receive-parse-test-'));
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

async function runParse(fixture, documentId, idempotencyKey = `parse:${documentId}`) {
  const { store, clock } = fixture;
  const job = store.enqueueJob(documentId, 'parse', idempotencyKey);
  const runner = createJobRunner({
    store,
    now: () => clock.value,
    leaseMs: 5_000,
    handlers: { parse: createParseHandler({ store }) },
  });
  return { job, runner, outcome: await runner.runOnce() };
}

test('receiveBytes stores original bytes and leaves a plain-text document received', () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    const body = '这是仅接收不解析的合成文档。\nreceive-only synthetic body.';
    const received = store.receiveBytes({
      bytes: Buffer.from(body, 'utf8'),
      originalName: 'receive-only.txt',
      ownerScope: 'lab',
    });

    assert.equal(received.status, 'received');
    assert.equal(received.deduped, false);
    assert.ok(received.documentId);

    const document = store.getDocument(received.documentId);
    assert.equal(document.status, 'received');
    assert.equal(document.original_name, 'receive-only.txt');
    assert.equal(document.mime, 'text/plain');
    assert.equal(document.owner_scope, 'lab');
    assert.equal(document.parser_profile, null);
    assert.deepEqual(store.readDocumentBytes(document.id), Buffer.from(body, 'utf8'));
    assert.deepEqual(store.listChunks(document.id), []);
    assert.deepEqual(store.search('合成文档'), []);

    const audit = store.listAudit(document.id);
    assert.ok(audit.some((row) => row.action === 'ingest.receive' && row.outcome === 'received'));
  } finally {
    dispose(fixture);
  }
});

test('receiveFile -> enqueueJob(parse) -> createParseHandler commits and becomes searchable', async () => {
  const fixture = createFixture();
  const { root, store, clock } = fixture;
  try {
    const source = join(root, 'synthetic-parse.txt');
    writeFileSync(source, '这是接收后解析的合成文档。\nsearchable synthetic phrase.', 'utf8');

    const received = store.receiveFile({ sourcePath: source, ownerScope: 'lab', sensitivity: 1 });
    assert.equal(received.status, 'received');
    assert.equal(store.getDocument(received.documentId).status, 'received');

    clock.value = 2_000;
    const { job, runner, outcome } = await runParse(fixture, received.documentId);
    assert.equal(outcome.documentId, received.documentId);
    assert.equal(outcome.status, 'committed');
    assert.ok(outcome.artifactId);
    assert.equal(outcome.blockCount, 1);
    assert.ok(outcome.chunkCount >= 1);
    assert.match(outcome.artifactSha256, /^[0-9a-f]{64}$/);

    const document = store.getDocument(received.documentId);
    assert.equal(document.status, 'committed');
    assert.equal(document.parser_profile, 'plain-text@1');

    const hits = store.search('合成文档', { ownerScope: 'lab' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].document_id, received.documentId);
    assert.match(hits[0].text, /合成文档/);

    const storedJob = store.getJob(job.id);
    assert.equal(storedJob.status, 'succeeded');
    assert.equal(storedJob.error_json, '{}');
    assert.equal(runner.runOnce(), null);

    const artifact = JSON.parse(readFileSync(
      join(root, 'objects', 'artifacts', received.documentId, 'normalized-v1.json'),
      'utf8',
    ));
    assert.equal(artifact.parserName, 'plain-text');
    assert.match(artifact.blocks[0].text, /合成文档/);
  } finally {
    dispose(fixture);
  }
});

test('an unknown parser rejects the document and blocks the parse job explicitly', async () => {
  const fixture = createFixture();
  const { store, clock } = fixture;
  try {
    const received = store.receiveBytes({
      bytes: SYNTHETIC_PDF_BYTES,
      originalName: 'synthetic.pdf',
      ownerScope: 'lab',
    });
    assert.equal(received.status, 'received');
    assert.equal(store.getDocument(received.documentId).mime, 'application/pdf');

    clock.value = 2_000;
    const { outcome } = await runParse(fixture, received.documentId);
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.error_code, 'UNSUPPORTED_PARSER');
    assert.deepEqual(JSON.parse(outcome.error_json), {
      documentId: received.documentId,
      mime: 'application/pdf',
    });
    assert.equal(store.getDocument(received.documentId).status, 'rejected');
    assert.deepEqual(store.search('synthetic'), []);
    assert.equal(outcome.error_json.includes('synthetic offline test document'), false);
  } finally {
    dispose(fixture);
  }
});

test('receiving the same bytes and owner scope is idempotent, including after commit', async () => {
  const fixture = createFixture();
  const { store, clock } = fixture;
  try {
    const bytes = Buffer.from('same synthetic receive content for idempotency', 'utf8');
    const first = store.receiveBytes({
      bytes,
      originalName: 'first.txt',
      ownerScope: 'lab',
      metadata: { fixture: 'first' },
    });
    const replay = store.receiveBytes({
      bytes,
      originalName: 'renamed.txt',
      ownerScope: 'lab',
      metadata: { fixture: 'second' },
    });

    assert.equal(replay.documentId, first.documentId);
    assert.equal(replay.deduped, true);
    assert.equal(replay.status, 'received');
    assert.equal(store.getDocument(first.documentId).original_name, 'first.txt');

    const otherOwner = store.receiveBytes({
      bytes,
      originalName: 'first.txt',
      ownerScope: 'other-lab',
    });
    assert.notEqual(otherOwner.documentId, first.documentId);
    assert.equal(otherOwner.deduped, false);

    clock.value = 2_000;
    const { outcome } = await runParse(fixture, first.documentId);
    assert.equal(outcome.status, 'committed');

    const afterCommit = store.receiveBytes({ bytes, originalName: 'again.txt', ownerScope: 'lab' });
    assert.equal(afterCommit.documentId, first.documentId);
    assert.equal(afterCommit.deduped, true);
    assert.equal(afterCommit.status, 'committed');
    assert.equal(store.listChunks(first.documentId).length, outcome.chunkCount);
  } finally {
    dispose(fixture);
  }
});

test('parse failures keep raw file bytes out of the persisted job detail', async () => {
  const fixture = createFixture();
  const { store, clock } = fixture;
  try {
    const body = 'SYNTHETIC RAW FILE BODY MUST NOT REACH JOB DETAIL';
    store.registerParser({
      name: 'exploding-synthetic',
      extensions: ['.boom'],
      parse() {
        const error = new Error(body);
        error.code = 'PARSER_FAILED';
        error.detail = {
          reason: body,
          message: body,
          content: body,
          nested: { note: body },
        };
        throw error;
      },
    });

    const received = store.receiveBytes({
      bytes: Buffer.from(body, 'utf8'),
      originalName: 'synthetic.boom',
    });
    assert.equal(received.status, 'received');

    clock.value = 2_000;
    const { outcome } = await runParse(fixture, received.documentId);
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.error_code, 'PARSER_FAILED');
    assert.equal(outcome.error_json.includes(body), false);
    assert.deepEqual(JSON.parse(outcome.error_json), {
      documentId: received.documentId,
      mime: 'application/octet-stream',
      parserName: 'exploding-synthetic',
    });
    assert.equal(store.getDocument(received.documentId).status, 'received');
  } finally {
    dispose(fixture);
  }
});

test('receive rejects oversize, macro-enabled, archive, and OLE inputs before parsing', () => {
  const fixture = createFixture({ maxBytes: 8 });
  const { store } = fixture;
  try {
    assert.throws(
      () => store.receiveBytes({ bytes: Buffer.from('123456789'), originalName: 'big.txt' }),
      /file exceeds maxBytes \(8\)/,
    );
    assert.deepEqual(
      store.receiveBytes({ bytes: Buffer.from('x'), originalName: 'macro.xlsm' }),
      { status: 'rejected', reason: 'ACTIVE_CONTENT_UNSUPPORTED', documentId: null },
    );
    assert.equal(
      store.receiveBytes({ bytes: Buffer.from('x'), originalName: 'archive.zip' }).reason,
      'ARCHIVE_OR_OLE_REQUIRES_SANDBOX',
    );
    assert.equal(
      store.receiveBytes({
        bytes: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
        originalName: 'renamed.txt',
      }).reason,
      'ARCHIVE_OR_OLE_REQUIRES_SANDBOX',
    );
    assert.equal(
      store.receiveBytes({
        bytes: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
        originalName: 'renamed.bin',
      }).reason,
      'ARCHIVE_OR_OLE_REQUIRES_SANDBOX',
    );
    assert.throws(
      () => store.receiveBytes({ bytes: 'not bytes', originalName: 'bad.txt' }),
      /bytes must be a Buffer or Uint8Array/,
    );
  } finally {
    dispose(fixture);
  }
});
