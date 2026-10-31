import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStore } from '../src/index.js';

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'umem-files-owner-scope-test-'));
}

function createFixture(options = {}) {
  const root = tempRoot();
  const store = new FileStore({
    dbPath: join(root, 'files.db'),
    storageRoot: join(root, 'objects'),
    ...options,
  });
  return { root, store };
}

function dispose(fixture) {
  fixture.store.close();
  rmSync(fixture.root, { recursive: true, force: true });
}

function expectCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, code);
    return true;
  });
}

function seed(store, ownerScope) {
  const marker = `${ownerScope}onlymarker`;
  const ingested = store.ingestText({
    originalName: `${ownerScope}.txt`,
    ownerScope,
    text: `Synthetic shared ${marker} owner isolation source.`,
  });
  const [chunk] = store.listChunks(ingested.documentId);
  store.updateEnrichment(chunk.id, {
    summary: `${ownerScope} summary`,
    tags: [ownerScope],
    facts: [{
      text: `${ownerScope} claim`,
      evidence: `Synthetic shared ${marker}`,
      confidence: 0.8,
    }],
  }, { status: 'succeeded' });
  return { documentId: ingested.documentId, chunkId: chunk.id, marker };
}

test('default requireOwnerScope=false keeps existing unscoped search and knowledge queries', () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    const alpha = seed(store, 'alpha');
    const beta = seed(store, 'beta');
    assert.equal(store.requireOwnerScope, false);

    const allHits = store.search('shared');
    assert.equal(allHits.length, 2);
    assert.deepEqual(new Set(allHits.map((hit) => hit.owner_scope)), new Set(['alpha', 'beta']));

    assert.equal(store.search('shared', { ownerScope: 'alpha' }).length, 1);
    assert.equal(store.search('alphaonlymarker', { ownerScope: 'alpha' }).length, 1);
    assert.equal(store.search('alphaonlymarker', { ownerScope: 'beta' }).length, 0);

    assert.equal(store.listKnowledgeClaims(alpha.documentId).length, 1);
    assert.equal(store.listKnowledgeTags(alpha.documentId).length, 1);
    assert.equal(store.listKnowledgeEntities(alpha.documentId).length, 0);
    assert.equal(store.listKnowledgeRelations(alpha.documentId).length, 0);
    assert.equal(store.getChunkKnowledge(alpha.chunkId).summaryText, 'alpha summary');
    assert.equal(store.listKnowledgeClaims(beta.documentId).length, 1);
  } finally {
    dispose(fixture);
  }
});

test('requireOwnerScope=true rejects missing search/knowledge scopes and isolates owners', () => {
  const fixture = createFixture({ requireOwnerScope: true });
  const { store } = fixture;
  try {
    const alpha = seed(store, 'alpha');
    const beta = seed(store, 'beta');

    expectCode(() => store.search('shared'), 'OWNER_SCOPE_REQUIRED');
    expectCode(() => store.search('shared', { ownerScope: '' }), 'OWNER_SCOPE_REQUIRED');
    expectCode(() => store.search('shared', { ownerScope: '   ' }), 'OWNER_SCOPE_REQUIRED');

    const alphaHits = store.search('shared', { ownerScope: 'alpha' });
    assert.equal(alphaHits.length, 1);
    assert.equal(alphaHits[0].document_id, alpha.documentId);
    assert.equal(alphaHits[0].owner_scope, 'alpha');
    assert.equal(alphaHits[0].text.includes('betaonlymarker'), false);

    const betaHits = store.search('shared', { ownerScope: 'beta' });
    assert.equal(betaHits.length, 1);
    assert.equal(betaHits[0].document_id, beta.documentId);
    assert.equal(betaHits[0].text.includes('alphaonlymarker'), false);

    assert.equal(store.search('alphaonlymarker', { ownerScope: 'beta' }).length, 0);
    assert.equal(store.search('betaonlymarker', { ownerScope: 'alpha' }).length, 0);

    for (const method of [
      'listKnowledgeClaims',
      'listKnowledgeTags',
      'listKnowledgeEntities',
      'listKnowledgeRelations',
    ]) {
      expectCode(() => store[method](alpha.documentId), 'OWNER_SCOPE_REQUIRED');
      expectCode(
        () => store[method](alpha.documentId, { ownerScope: 'beta' }),
        'DOCUMENT_NOT_FOUND',
      );
      assert.equal(store[method](alpha.documentId, { ownerScope: 'alpha' }).length, method === 'listKnowledgeEntities' || method === 'listKnowledgeRelations' ? 0 : 1);
    }

    const alphaClaims = store.listKnowledgeClaims(alpha.documentId, { ownerScope: 'alpha' });
    assert.equal(alphaClaims[0].claim_text, 'alpha claim');
    assert.equal(alphaClaims[0].evidence_text, 'Synthetic shared alphaonlymarker');
    assert.equal(alphaClaims[0].evidence_text.includes('betaonlymarker'), false);

    expectCode(() => store.getChunkKnowledge(alpha.chunkId), 'OWNER_SCOPE_REQUIRED');
    expectCode(
      () => store.getChunkKnowledge(alpha.chunkId, { ownerScope: 'beta' }),
      'DOCUMENT_NOT_FOUND',
    );
    const knowledge = store.getChunkKnowledge(alpha.chunkId, { ownerScope: 'alpha' });
    assert.equal(knowledge.documentId, alpha.documentId);
    assert.equal(knowledge.summaryText, 'alpha summary');
    assert.equal(knowledge.claims.length, 1);
    assert.equal(knowledge.claims[0].claim_text, 'alpha claim');
    assert.equal(JSON.stringify(knowledge).includes('beta claim'), false);
  } finally {
    dispose(fixture);
  }
});

test('receive/ingest may still use the default owner scope, but reads must bind it explicitly', () => {
  const fixture = createFixture({ requireOwnerScope: true });
  const { store } = fixture;
  try {
    const received = store.receiveBytes({
      bytes: Buffer.from('default owner receive marker', 'utf8'),
      originalName: 'default-receive.txt',
    });
    assert.equal(received.status, 'received');
    assert.equal(store.getDocument(received.documentId).owner_scope, 'default');

    const ingested = store.ingestText({
      originalName: 'default-ingest.txt',
      text: 'default owner ingest marker',
    });
    assert.equal(store.getDocument(ingested.documentId).owner_scope, 'default');
    // The receive-only document is not committed, so only the ingested
    // document contributes a search hit.
    assert.equal(store.search('marker', { ownerScope: 'default' }).length, 1);
    expectCode(() => store.search('marker'), 'OWNER_SCOPE_REQUIRED');
    expectCode(
      () => store.listKnowledgeClaims(ingested.documentId),
      'OWNER_SCOPE_REQUIRED',
    );
  } finally {
    dispose(fixture);
  }
});

test('requireOwnerScope must be an explicit boolean', () => {
  const root = tempRoot();
  try {
    assert.throws(
      () => new FileStore({
        dbPath: join(root, 'files.db'),
        storageRoot: join(root, 'objects'),
        requireOwnerScope: 'yes',
      }),
      /requireOwnerScope must be a boolean/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
