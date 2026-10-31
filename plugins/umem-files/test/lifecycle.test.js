import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { FileStore, createFilePlugin } from '../src/index.js';

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'umem-files-lifecycle-test-'));
}

function createFixture(options = {}) {
  const root = tempRoot();
  const clock = { value: 10_000 };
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

function countRows(store, table, documentId) {
  return Number(
    store.db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE document_id = ?`)
      .get(documentId).count,
  );
}

function objectRow(store, digest) {
  return store.db.prepare('SELECT * FROM file_object WHERE sha256 = ?').get(digest) ?? null;
}

function absoluteObjectPath(store, row) {
  return resolve(store.storageRoot, row.storage_relpath);
}

function addKnowledge(store, documentId, label) {
  const [chunk] = store.listChunks(documentId);
  store.updateEnrichment(chunk.id, {
    summary: `${label} synthetic summary`,
    tags: [label, 'lifecycle'],
    facts: [{
      text: `${label} grounded claim`,
      evidence: 'Synthetic Alice works at Acme Corp',
      confidence: 0.9,
    }],
    entities: [
      { name: 'Alice', type: 'person', evidence: 'Alice', confidence: 0.9 },
      { name: 'Acme Corp', type: 'organization', evidence: 'Acme Corp', confidence: 0.8 },
    ],
    relations: [{
      subject: 'Alice',
      predicate: 'works at',
      object: 'Acme Corp',
      evidence: 'Alice works at Acme Corp',
      confidence: 0.7,
    }],
  }, { status: 'succeeded', profile: 'lifecycle-test', model: 'synthetic' });
}

test('purge keeps a shared original object until the last document reference is gone', () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    const text = 'Synthetic Alice works at Acme Corp for lifecycle testing.';
    const alpha = store.ingestText({
      originalName: 'alpha.txt',
      ownerScope: 'alpha',
      text,
    });
    const beta = store.ingestText({
      originalName: 'beta.txt',
      ownerScope: 'beta',
      text,
    });
    assert.equal(alpha.status, 'committed');
    assert.equal(beta.status, 'committed');
    assert.notEqual(alpha.documentId, beta.documentId);

    addKnowledge(store, alpha.documentId, 'alpha');
    addKnowledge(store, beta.documentId, 'beta');

    const alphaDocument = store.getDocument(alpha.documentId);
    const betaDocument = store.getDocument(beta.documentId);
    const digest = alphaDocument.object_sha256;
    assert.deepEqual(Buffer.from(betaDocument.object_sha256), Buffer.from(digest));

    const object = objectRow(store, digest);
    assert.ok(object);
    const originalObjectFile = absoluteObjectPath(store, object);
    assert.ok(existsSync(originalObjectFile));

    const alphaArtifacts = store.db.prepare(
      'SELECT storage_relpath FROM file_artifact WHERE document_id = ?'
    ).all(alpha.documentId);
    assert.equal(alphaArtifacts.length, 1);
    const alphaArtifactFile = resolve(store.storageRoot, alphaArtifacts[0].storage_relpath);
    assert.ok(existsSync(alphaArtifactFile));

    assert.equal(countRows(store, 'file_knowledge_summary', alpha.documentId), 1);
    assert.equal(countRows(store, 'file_knowledge_claim', alpha.documentId), 1);
    assert.equal(countRows(store, 'file_knowledge_tag', alpha.documentId), 2);
    assert.equal(countRows(store, 'file_knowledge_entity', alpha.documentId), 2);
    assert.equal(countRows(store, 'file_knowledge_relation', alpha.documentId), 1);

    const first = store.purgeDocument(alpha.documentId, {
      actor: 'retention-test',
      reason: 'synthetic shared-object purge',
    });
    assert.equal(first.status, 'purged');
    assert.equal(first.objectDeleted, false);
    assert.equal(first.objectFileDeleted, false);
    assert.equal(first.artifactCount, 1);
    assert.equal(first.artifactFilesDeleted, 1);
    assert.equal(first.chunkCount, 1);

    assert.equal(store.getDocument(alpha.documentId), null);
    assert.ok(existsSync(originalObjectFile), 'shared object file must remain');
    assert.ok(objectRow(store, digest), 'shared object row must remain');
    assert.equal(existsSync(alphaArtifactFile), false);

    for (const table of [
      'file_artifact',
      'file_block',
      'file_chunk',
      'file_job',
      'file_knowledge_summary',
      'file_knowledge_claim',
      'file_knowledge_tag',
      'file_knowledge_entity',
      'file_knowledge_relation',
    ]) {
      assert.equal(countRows(store, table, alpha.documentId), 0, table);
    }
    assert.throws(
      () => store.listKnowledgeClaims(alpha.documentId),
      (error) => error.code === 'DOCUMENT_NOT_FOUND',
    );

    // The FTS row and artifact are gone, but the second document is intact.
    assert.deepEqual(store.search('Synthetic').map((hit) => hit.document_id), [beta.documentId]);
    assert.deepEqual(store.readDocumentBytes(beta.documentId), Buffer.from(text, 'utf8'));
    assert.equal(store.getDocument(beta.documentId).status, 'committed');

    const auditRows = store.db.prepare(
      "SELECT * FROM file_audit WHERE action = 'purge' ORDER BY id ASC"
    ).all();
    assert.equal(auditRows.length, 1);
    const audit = auditRows[0];
    assert.equal(audit.document_id, null);
    assert.equal(audit.actor, 'retention-test');
    assert.equal(audit.outcome, 'purged');
    assert.equal(Buffer.from(audit.input_sha256).toString('hex'), Buffer.from(digest).toString('hex'));
    const detail = JSON.parse(audit.detail_json);
    assert.deepEqual(Object.keys(detail).sort(), [
      'artifactCount',
      'chunkCount',
      'knowledgeRowCount',
      'mime',
      'reason',
      'sha256',
      'sizeBytes',
    ]);
    assert.equal(detail.sha256, Buffer.from(digest).toString('hex'));
    assert.equal(detail.reason, 'synthetic shared-object purge');
    assert.equal(detail.mime, 'text/plain');
    assert.equal(detail.sizeBytes, Buffer.byteLength(text, 'utf8'));
    assert.equal(detail.artifactCount, 1);
    assert.equal(detail.chunkCount, 1);
    assert.equal(detail.knowledgeRowCount, 7);
    assert.equal(JSON.stringify(detail).includes('Synthetic Alice'), false);
    assert.equal(JSON.stringify(audit).includes('alpha.txt'), false);

    // A corrupt artifact row must not be able to unlink the shared object while
    // another document still references it.
    const betaArtifact = store.db.prepare(
      'SELECT * FROM file_artifact WHERE document_id = ?'
    ).get(beta.documentId);
    const betaArtifactRelpath = betaArtifact.storage_relpath;
    store.db.prepare('UPDATE file_artifact SET storage_relpath = ? WHERE id = ?')
      .run(object.storage_relpath, betaArtifact.id);
    assert.throws(
      () => store.purgeDocument(beta.documentId),
      (error) => error.code === 'STORAGE_PATH_CONFLICT',
    );
    assert.ok(existsSync(originalObjectFile), 'aliased artifact must not delete the shared object');
    assert.ok(store.getDocument(beta.documentId));
    store.db.prepare('UPDATE file_artifact SET storage_relpath = ? WHERE id = ?')
      .run(betaArtifactRelpath, betaArtifact.id);

    const second = store.purgeDocument(beta.documentId, {
      actor: 'retention-test',
      reason: 'last shared-object reference',
    });
    assert.equal(second.objectDeleted, true);
    assert.equal(second.objectFileDeleted, true);
    assert.equal(store.getDocument(beta.documentId), null);
    assert.equal(objectRow(store, digest), null);
    assert.equal(existsSync(originalObjectFile), false);
    assert.deepEqual(store.search('Synthetic'), []);
    assert.equal(Number(store.db.prepare(
      "SELECT COUNT(*) AS count FROM file_audit WHERE action = 'purge'"
    ).get().count), 2);

    assert.throws(
      () => store.purgeDocument(beta.documentId),
      (error) => error.code === 'DOCUMENT_NOT_FOUND',
    );
    assert.throws(
      () => store.purgeDocument('00000000-0000-4000-8000-000000000000'),
      (error) => error.code === 'DOCUMENT_NOT_FOUND',
    );
  } finally {
    dispose(fixture);
  }
});

test('purgeExpiredDocuments honors retention, NULL, deleted status, and limit', () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    const expiredEarly = store.ingestText({
      originalName: 'expired-early.txt',
      ownerScope: 'retention-early',
      text: 'Synthetic retention early source.',
      retentionUntil: 1_000,
    });
    const expiredLate = store.ingestText({
      originalName: 'expired-late.txt',
      ownerScope: 'retention-late',
      text: 'Synthetic retention late source.',
      retentionUntil: 1_500,
    });
    const notExpired = store.ingestText({
      originalName: 'not-expired.txt',
      ownerScope: 'retention-future',
      text: 'Synthetic retention future source.',
      retentionUntil: 5_000,
    });
    const noRetention = store.ingestText({
      originalName: 'no-retention.txt',
      ownerScope: 'retention-null',
      text: 'Synthetic retention null source.',
      retentionUntil: null,
    });
    const deletedExpired = store.ingestText({
      originalName: 'deleted-expired.txt',
      ownerScope: 'retention-deleted',
      text: 'Synthetic retention deleted source.',
      retentionUntil: 1_000,
    });
    store.db.prepare("UPDATE file_document SET status = 'deleted' WHERE id = ?")
      .run(deletedExpired.documentId);

    const first = store.purgeExpiredDocuments({
      now: 2_000,
      actor: 'retention-worker',
      limit: 1,
    });
    assert.deepEqual(first, {
      now: 2_000,
      count: 1,
      documents: [{ documentId: expiredEarly.documentId, status: 'purged' }],
    });
    assert.equal(store.getDocument(expiredEarly.documentId), null);
    assert.ok(store.getDocument(expiredLate.documentId));
    assert.ok(store.getDocument(notExpired.documentId));
    assert.ok(store.getDocument(noRetention.documentId));
    assert.ok(store.getDocument(deletedExpired.documentId));
    assert.equal(JSON.stringify(first).includes('Synthetic retention'), false);

    const second = store.purgeExpiredDocuments({
      now: 2_000,
      actor: 'retention-worker',
      limit: 10,
    });
    assert.deepEqual(second.documents, [
      { documentId: expiredLate.documentId, status: 'purged' },
    ]);
    assert.equal(second.count, 1);
    assert.equal(store.getDocument(expiredLate.documentId), null);

    const third = store.purgeExpiredDocuments({ now: 2_000, actor: 'retention-worker' });
    assert.deepEqual(third, { now: 2_000, count: 0, documents: [] });

    // Retention is manual and explicit: NULL and future timestamps are never
    // selected, and a `deleted` status is not automatically purged either.
    assert.ok(store.getDocument(notExpired.documentId));
    assert.ok(store.getDocument(noRetention.documentId));
    assert.ok(store.getDocument(deletedExpired.documentId));
    assert.equal(store.getDocument(deletedExpired.documentId).status, 'deleted');

    // An explicit call can still destroy a document without retention.
    const explicit = store.purgeDocument(noRetention.documentId, {
      actor: 'retention-worker',
      reason: 'explicit no-retention purge',
    });
    assert.equal(explicit.status, 'purged');
    assert.equal(store.getDocument(noRetention.documentId), null);

    const auditRows = store.db.prepare(
      "SELECT * FROM file_audit WHERE action = 'purge' ORDER BY id ASC"
    ).all();
    assert.equal(auditRows.length, 3);
    assert.ok(auditRows.every((row) => row.actor === 'retention-worker'));
    assert.deepEqual(
      auditRows.map((row) => JSON.parse(row.detail_json).reason),
      ['retention_expired', 'retention_expired', 'explicit no-retention purge'],
    );
  } finally {
    dispose(fixture);
  }
});

test('purge fails closed on escaped paths and treats missing files as idempotent', () => {
  const fixture = createFixture();
  const { root, store } = fixture;
  try {
    const text = 'Synthetic path safety source.';
    const inserted = store.ingestText({
      originalName: 'path-safety.txt',
      ownerScope: 'path-safety',
      text,
    });
    const documentId = inserted.documentId;
    const document = store.getDocument(documentId);
    const digest = document.object_sha256;

    const artifact = store.db.prepare(
      'SELECT * FROM file_artifact WHERE document_id = ?'
    ).get(documentId);
    const artifactRelpath = artifact.storage_relpath;
    const object = objectRow(store, digest);
    const objectRelpath = object.storage_relpath;

    const outsideArtifact = join(root, 'outside-artifact.txt');
    writeFileSync(outsideArtifact, 'DO NOT DELETE ARTIFACT', 'utf8');
    store.db.prepare('UPDATE file_artifact SET storage_relpath = ? WHERE id = ?')
      .run('../outside-artifact.txt', artifact.id);

    assert.throws(
      () => store.purgeDocument(documentId),
      (error) => error.code === 'STORAGE_PATH_ESCAPE',
    );
    assert.equal(readFileSync(outsideArtifact, 'utf8'), 'DO NOT DELETE ARTIFACT');
    assert.ok(store.getDocument(documentId));
    assert.equal(countRows(store, 'file_artifact', documentId), 1);
    assert.equal(countRows(store, 'file_chunk', documentId), 1);

    store.db.prepare('UPDATE file_artifact SET storage_relpath = ? WHERE id = ?')
      .run(artifactRelpath, artifact.id);

    const outsideObject = join(root, 'outside-object.bin');
    writeFileSync(outsideObject, Buffer.from('DO NOT DELETE OBJECT'));
    store.db.prepare('UPDATE file_object SET storage_relpath = ? WHERE sha256 = ?')
      .run('../outside-object.bin', digest);

    assert.throws(
      () => store.purgeDocument(documentId),
      (error) => error.code === 'STORAGE_PATH_ESCAPE',
    );
    assert.equal(readFileSync(outsideObject, 'utf8'), 'DO NOT DELETE OBJECT');
    assert.ok(store.getDocument(documentId));
    assert.ok(objectRow(store, digest));

    store.db.prepare('UPDATE file_object SET storage_relpath = ? WHERE sha256 = ?')
      .run(objectRelpath, digest);

    // Files disappearing between lookup and purge are safe and idempotent.
    unlinkSync(resolve(store.storageRoot, artifactRelpath));
    unlinkSync(absoluteObjectPath(store, objectRow(store, digest)));
    const purged = store.purgeDocument(documentId, {
      actor: 'path-safety-test',
      reason: 'missing files are idempotent',
    });
    assert.equal(purged.status, 'purged');
    assert.equal(purged.artifactFilesDeleted, 0);
    assert.equal(purged.objectDeleted, true);
    assert.equal(purged.objectFileDeleted, false);
    assert.equal(store.getDocument(documentId), null);
    assert.equal(objectRow(store, digest), null);
  } finally {
    dispose(fixture);
  }
});

test('createFilePlugin exposes the lifecycle API', () => {
  const root = tempRoot();
  const clock = { value: 10_000 };
  const plugin = createFilePlugin({
    dbPath: join(root, 'files.db'),
    storageRoot: join(root, 'objects'),
    now: () => clock.value,
  });
  try {
    assert.equal(typeof plugin.purgeDocument, 'function');
    assert.equal(typeof plugin.purgeExpiredDocuments, 'function');

    const direct = plugin.ingestText({
      originalName: 'plugin-direct.txt',
      text: 'Synthetic plugin lifecycle direct source.',
    });
    const directPurge = plugin.purgeDocument(direct.documentId, { actor: 'plugin-test' });
    assert.equal(directPurge.status, 'purged');
    assert.equal(plugin.getDocument(direct.documentId), null);

    const expired = plugin.ingestText({
      originalName: 'plugin-expired.txt',
      text: 'Synthetic plugin lifecycle expired source.',
      retentionUntil: 1,
    });
    clock.value += 100;
    const batch = plugin.purgeExpiredDocuments({ now: 2, actor: 'plugin-test' });
    assert.deepEqual(batch, {
      now: 2,
      count: 1,
      documents: [{ documentId: expired.documentId, status: 'purged' }],
    });
  } finally {
    plugin.close();
    rmSync(root, { recursive: true, force: true });
  }
});
