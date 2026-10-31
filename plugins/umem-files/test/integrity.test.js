import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FileStore } from '../src/index.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'umem-files-integrity-test-'));
  const store = new FileStore({
    dbPath: join(root, 'files.db'),
    storageRoot: join(root, 'objects'),
  });
  return { root, store };
}

function dispose({ root, store }) {
  store.close();
  rmSync(root, { recursive: true, force: true });
}

test('readDocumentBytes verifies stored size and SHA-256 before parsing', () => {
  const fixtureState = fixture();
  try {
    const source = Buffer.from('integrity source text', 'utf8');
    const received = fixtureState.store.receiveBytes({
      bytes: source,
      originalName: 'integrity.txt',
    });
    assert.deepEqual(fixtureState.store.readDocumentBytes(received.documentId), source);

    const document = fixtureState.store.getDocument(received.documentId);
    const object = fixtureState.store.db.prepare(
      'SELECT storage_relpath FROM file_object WHERE sha256 = ?',
    ).get(document.object_sha256);
    const fullPath = join(fixtureState.store.storageRoot, object.storage_relpath);
    writeFileSync(fullPath, Buffer.from('tampered bytes', 'utf8'));

    assert.throws(
      () => fixtureState.store.readDocumentBytes(received.documentId),
      (error) => error?.code === 'OBJECT_INTEGRITY_MISMATCH',
    );
  } finally {
    dispose(fixtureState);
  }
});

test('readDocumentBytes rejects a size-only mismatch and never returns altered bytes', () => {
  const fixtureState = fixture();
  try {
    const source = Buffer.from('fixed length source', 'utf8');
    const received = fixtureState.store.receiveBytes({
      bytes: source,
      originalName: 'size.txt',
    });
    const document = fixtureState.store.getDocument(received.documentId);
    const object = fixtureState.store.db.prepare(
      'SELECT storage_relpath FROM file_object WHERE sha256 = ?',
    ).get(document.object_sha256);
    const fullPath = join(fixtureState.store.storageRoot, object.storage_relpath);
    const replacement = Buffer.alloc(source.length, 0x58);
    writeFileSync(fullPath, replacement);

    assert.throws(
      () => fixtureState.store.readDocumentBytes(received.documentId),
      (error) => error?.code === 'OBJECT_INTEGRITY_MISMATCH',
    );
  } finally {
    dispose(fixtureState);
  }
});
