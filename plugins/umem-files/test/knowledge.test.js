import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileStore,
  createEnrichHandler,
  createJobRunner,
  createParseHandler,
  normalizeKnowledgeTag,
  textHash,
  validateEnrichment,
  validateKnowledgeEntities,
  validateKnowledgeRelations,
} from '../src/index.js';

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'umem-files-knowledge-test-'));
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

async function receiveAndParse(fixture, {
  text,
  originalName = 'synthetic-knowledge.txt',
  ownerScope = 'lab',
} = {}) {
  const { store, clock } = fixture;
  const received = store.receiveBytes({
    bytes: Buffer.from(text, 'utf8'),
    originalName,
    ownerScope,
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
      enrich: createEnrichHandler({
        store,
        enricher,
        maxChunks: options.maxChunks,
        profile: options.profile,
        model: options.model,
      }),
    },
  });
  return { job, outcome: await runner.runOnce() };
}

function countKnowledgeRows(store, table, documentId) {
  return Number(
    store.db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE document_id = ?`)
      .get(documentId).count,
  );
}

test('validated enrichment projects summary, tags, and two grounded claims', async () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    const text = [
      'Synthetic alpha policy fact for the knowledge layer.',
      'Synthetic beta policy fact for offline tests.',
    ].join('\n');
    const { documentId } = await receiveAndParse(fixture, { text });
    const [chunk] = store.listChunks(documentId);
    assert.equal(store.listChunks(documentId).length, 1);

    const enricher = async () => ({
      summary: 'Synthetic policy summary',
      tags: [' 知识库 ', 'POLICY', 'policy', '  Offline  '],
      facts: [
        {
          text: 'Alpha grounded claim',
          evidence: 'Synthetic alpha policy fact',
          confidence: 0.91,
        },
        {
          text: 'Beta grounded claim',
          evidence: 'Synthetic beta policy fact',
          confidence: 0.72,
        },
      ],
    });

    const { outcome } = await runEnrich(fixture, documentId, enricher, {
      profile: { profile: 'local-qwen@1', model: 'Qwen2.5-7B-Instruct' },
    });
    assert.deepEqual(outcome, { documentId, processed: 1, succeeded: 1, failed: 0 });

    const claims = store.listKnowledgeClaims(documentId);
    assert.equal(claims.length, 2);
    assert.deepEqual(claims.map((claim) => claim.ordinal), [0, 1]);
    assert.deepEqual(claims.map((claim) => claim.claim_text), [
      'Alpha grounded claim',
      'Beta grounded claim',
    ]);
    assert.deepEqual(claims.map((claim) => claim.evidence_text), [
      'Synthetic alpha policy fact',
      'Synthetic beta policy fact',
    ]);
    assert.deepEqual(claims.map((claim) => claim.confidence), [0.91, 0.72]);
    assert.deepEqual(claims.map((claim) => claim.locator), [chunk.locator, chunk.locator]);
    assert.equal(claims[0].chunk_id, chunk.id);
    assert.equal(claims[0].document_id, documentId);
    assert.equal(claims[0].status, 'active');
    assert.equal(claims[0].profile, 'local-qwen@1');
    assert.equal(claims[0].model, 'Qwen2.5-7B-Instruct');
    assert.equal(
      claims[0].evidence_sha256,
      textHash('Synthetic alpha policy fact').toString('hex'),
    );
    assert.match(claims[0].evidence_sha256, /^[0-9a-f]{64}$/);

    const tags = store.listKnowledgeTags(documentId);
    assert.deepEqual(tags.map((tag) => tag.tag_normalized), ['offline', 'policy', '知识库']);
    assert.deepEqual(tags.map((tag) => tag.tag), ['  Offline  ', 'POLICY', ' 知识库 ']);
    assert.ok(tags.every((tag) => tag.profile === 'local-qwen@1'));
    assert.ok(tags.every((tag) => tag.model === 'Qwen2.5-7B-Instruct'));

    const filtered = store.listKnowledgeTags(documentId, { tag: '  pOlIcY  ' });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].tag, 'POLICY');

    const knowledge = store.getChunkKnowledge(chunk.id);
    assert.equal(knowledge.chunkId, chunk.id);
    assert.equal(knowledge.documentId, documentId);
    assert.equal(knowledge.summary.summary, 'Synthetic policy summary');
    assert.equal(knowledge.summaryText, 'Synthetic policy summary');
    assert.equal(knowledge.summary.profile, 'local-qwen@1');
    assert.equal(knowledge.summary.model, 'Qwen2.5-7B-Instruct');
    assert.equal(knowledge.claims.length, 2);
    assert.equal(knowledge.tags.length, 3);

    assert.equal(store.listKnowledgeClaims(documentId, { chunkId: chunk.id }).length, 2);
    assert.equal(store.listKnowledgeClaims(documentId, { status: 'active' }).length, 2);
    assert.deepEqual(store.listKnowledgeClaims(documentId, { status: 'withdrawn' }), []);
    assert.equal(countKnowledgeRows(store, 'file_knowledge_claim', documentId), 2);
    assert.equal(countKnowledgeRows(store, 'file_knowledge_tag', documentId), 3);
    assert.equal(countKnowledgeRows(store, 'file_knowledge_summary', documentId), 1);
  } finally {
    dispose(fixture);
  }
});

test('re-projecting the same chunk replaces its rows idempotently', async () => {
  const fixture = createFixture();
  const { store, clock } = fixture;
  try {
    const ingested = store.ingestText({
      originalName: 'synthetic-reproject.txt',
      text: 'Synthetic alpha source. Synthetic beta source. Synthetic gamma source.',
    });
    const { documentId } = ingested;
    const [chunk] = store.listChunks(documentId);
    clock.value += 100;

    store.updateEnrichment(chunk.id, {
      summary: 'first projection',
      tags: ['alpha', 'beta'],
      facts: [
        { text: 'first claim', evidence: 'Synthetic alpha source', confidence: 0.4 },
        { text: 'second claim', evidence: 'Synthetic beta source', confidence: 0.5 },
      ],
    }, { status: 'succeeded', profile: 'local-qwen@1' });

    assert.equal(store.listKnowledgeClaims(documentId).length, 2);
    assert.equal(store.listKnowledgeTags(documentId).length, 2);

    clock.value += 100;
    store.updateEnrichment(chunk.id, {
      summary: 'second projection',
      tags: ['gamma'],
      facts: [
        { text: 'replacement claim', evidence: 'Synthetic gamma source', confidence: 0.8 },
      ],
    }, {
      status: 'succeeded',
      profile: 'local-qwen@2',
      model: 'qwen-test-model',
    });

    const claims = store.listKnowledgeClaims(documentId);
    assert.equal(claims.length, 1);
    assert.equal(claims[0].claim_text, 'replacement claim');
    assert.equal(claims[0].evidence_text, 'Synthetic gamma source');
    assert.equal(claims[0].profile, 'local-qwen@2');
    assert.equal(claims[0].model, 'qwen-test-model');

    const tags = store.listKnowledgeTags(documentId);
    assert.deepEqual(tags.map((tag) => tag.tag_normalized), ['gamma']);
    assert.equal(tags[0].profile, 'local-qwen@2');
    assert.equal(tags[0].model, 'qwen-test-model');

    assert.equal(store.getChunkKnowledge(chunk.id).summary.summary, 'second projection');
    assert.equal(countKnowledgeRows(store, 'file_knowledge_claim', documentId), 1);
    assert.equal(countKnowledgeRows(store, 'file_knowledge_tag', documentId), 1);
    assert.equal(countKnowledgeRows(store, 'file_knowledge_summary', documentId), 1);

    // Repeating the exact same projection is also a replacement, not an append.
    clock.value += 100;
    store.updateEnrichment(chunk.id, {
      summary: 'second projection',
      tags: ['gamma'],
      facts: [
        { text: 'replacement claim', evidence: 'Synthetic gamma source', confidence: 0.8 },
      ],
    }, {
      status: 'succeeded',
      profile: 'local-qwen@2',
      model: 'qwen-test-model',
    });
    assert.equal(store.listKnowledgeClaims(documentId).length, 1);
    assert.equal(store.listKnowledgeTags(documentId).length, 1);
    assert.equal(countKnowledgeRows(store, 'file_knowledge_summary', documentId), 1);
  } finally {
    dispose(fixture);
  }
});

test('failed, needs_review, skipped, and invalid evidence leave no active projection', async () => {
  const fixture = createFixture();
  const { store, clock } = fixture;
  try {
    const body = 'SYNTHETIC INVALID EVIDENCE BODY MUST NOT LEAK';
    const { documentId } = await receiveAndParse(fixture, { text: body });
    const [chunk] = store.listChunks(documentId);

    const validEnrichment = {
      summary: 'temporary projection',
      tags: ['temporary'],
      facts: [{ text: 'temporary claim', evidence: 'SYNTHETIC INVALID', confidence: 0.7 }],
    };
    clock.value += 100;
    store.updateEnrichment(chunk.id, validEnrichment, { status: 'succeeded' });
    assert.equal(store.listKnowledgeClaims(documentId).length, 1);

    for (const status of ['failed', 'needs_review', 'skipped']) {
      clock.value += 100;
      store.updateEnrichment(chunk.id, validEnrichment, { status: 'succeeded' });
      assert.equal(store.listKnowledgeClaims(documentId).length, 1, `seed ${status}`);
      clock.value += 100;
      store.updateEnrichment(chunk.id, { errorCode: 'ENRICH_FAILED' }, { status });
      assert.equal(store.listKnowledgeClaims(documentId).length, 0, status);
      assert.equal(store.listKnowledgeTags(documentId).length, 0, status);
      assert.equal(store.getChunkKnowledge(chunk.id).summary, null, status);
    }

    // Defensive direct call: an unverified fact never reaches knowledge tables.
    clock.value += 100;
    store.updateEnrichment(chunk.id, {
      summary: 'unverified projection',
      tags: ['unverified'],
      facts: [{ text: 'unverified claim', evidence: 'not an exact source substring' }],
    }, { status: 'succeeded' });
    assert.equal(store.listChunks(documentId)[0].enrichment_status, 'succeeded');
    assert.deepEqual(store.listKnowledgeClaims(documentId), []);
    assert.deepEqual(store.listKnowledgeTags(documentId), []);
    assert.equal(store.getChunkKnowledge(chunk.id).summary, null);
  } finally {
    dispose(fixture);
  }

  const invalidFixture = createFixture();
  try {
    const body = 'SYNTHETIC INVALID HANDLER BODY THAT MUST NOT BE COPIED';
    const { documentId } = await receiveAndParse(invalidFixture, { text: body });
    const enricher = async ({ text }) => ({
      summary: 'invalid handler summary',
      tags: ['invalid'],
      facts: [{
        text: 'invalid handler claim',
        evidence: `${text} is not an exact substring`,
      }],
    });

    const { outcome } = await runEnrich(invalidFixture, documentId, enricher);
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.error_code, 'ENRICH_FAILED');
    assert.equal(outcome.error_json.includes(body), false);
    assert.equal(outcome.error_json.includes('invalid handler claim'), false);

    const [chunk] = invalidFixture.store.listChunks(documentId);
    assert.equal(chunk.enrichment_status, 'failed');
    assert.deepEqual(invalidFixture.store.listKnowledgeClaims(documentId), []);
    assert.deepEqual(invalidFixture.store.listKnowledgeTags(documentId), []);
    assert.equal(invalidFixture.store.getChunkKnowledge(chunk.id).summary, null);
  } finally {
    dispose(invalidFixture);
  }
});

test('documents and owners are isolated, and deleting a document cascades knowledge', async () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    const sharedText = 'Synthetic shared owner isolation source.';
    const alpha = await receiveAndParse(fixture, {
      text: sharedText,
      originalName: 'alpha.txt',
      ownerScope: 'alpha',
    });
    const beta = await receiveAndParse(fixture, {
      text: sharedText,
      originalName: 'alpha.txt',
      ownerScope: 'beta',
    });
    assert.notEqual(alpha.documentId, beta.documentId);

    for (const [documentId, label] of [[alpha.documentId, 'alpha'], [beta.documentId, 'beta']]) {
      await runEnrich(fixture, documentId, async () => ({
        summary: `${label} summary`,
        tags: [label],
        facts: [{ text: `${label} claim`, evidence: 'Synthetic shared owner', confidence: 0.6 }],
      }));
    }

    const alphaClaims = store.listKnowledgeClaims(alpha.documentId);
    const betaClaims = store.listKnowledgeClaims(beta.documentId);
    assert.deepEqual(alphaClaims.map((claim) => claim.claim_text), ['alpha claim']);
    assert.deepEqual(betaClaims.map((claim) => claim.claim_text), ['beta claim']);
    assert.deepEqual(
      store.listKnowledgeTags(alpha.documentId).map((tag) => tag.tag_normalized),
      ['alpha'],
    );
    assert.deepEqual(
      store.listKnowledgeTags(beta.documentId).map((tag) => tag.tag_normalized),
      ['beta'],
    );

    store.db.prepare('DELETE FROM file_document WHERE id = ?').run(alpha.documentId);
    assert.equal(countKnowledgeRows(store, 'file_knowledge_claim', alpha.documentId), 0);
    assert.equal(countKnowledgeRows(store, 'file_knowledge_tag', alpha.documentId), 0);
    assert.equal(countKnowledgeRows(store, 'file_knowledge_summary', alpha.documentId), 0);
    assert.throws(
      () => store.listKnowledgeClaims(alpha.documentId),
      (error) => error.code === 'DOCUMENT_NOT_FOUND',
    );

    assert.equal(store.listKnowledgeClaims(beta.documentId).length, 1);
    assert.equal(store.listKnowledgeTags(beta.documentId).length, 1);
    assert.equal(countKnowledgeRows(store, 'file_knowledge_claim', beta.documentId), 1);

    const [betaChunk] = store.listChunks(beta.documentId);
    store.db.prepare('DELETE FROM file_chunk WHERE id = ?').run(betaChunk.id);
    assert.equal(countKnowledgeRows(store, 'file_knowledge_claim', beta.documentId), 0);
    assert.equal(countKnowledgeRows(store, 'file_knowledge_tag', beta.documentId), 0);
    assert.equal(countKnowledgeRows(store, 'file_knowledge_summary', beta.documentId), 0);
    assert.throws(
      () => store.getChunkKnowledge(betaChunk.id),
      (error) => error.code === 'CHUNK_NOT_FOUND',
    );
  } finally {
    dispose(fixture);
  }
});

test('profile/model are persisted and Chinese/English tags normalize deterministically', () => {
  const fixture = createFixture();
  const { store, clock } = fixture;
  try {
    const ingested = store.ingestText({
      originalName: 'synthetic-tags.txt',
      text: 'Synthetic tag normalization source text.',
    });
    const [chunk] = store.listChunks(ingested.documentId);
    clock.value += 100;

    store.updateEnrichment(chunk.id, {
      summary: 'tag normalization summary',
      tags: ['  知识库  ', 'CAFÉ', 'café', 'Mixed CASE', 'Straße', 'STRASSE', '   '],
      facts: [{
        text: 'tag claim',
        evidence: 'Synthetic tag normalization',
        confidence: 0.55,
      }],
    }, { status: 'succeeded', profile: 'local-qwen@3', model: 'qwen-tag-model' });

    const tags = store.listKnowledgeTags(ingested.documentId);
    assert.deepEqual(
      tags.map((tag) => tag.tag_normalized),
      ['café', 'mixed case', 'strasse', '知识库'],
    );
    assert.deepEqual(
      tags.map((tag) => tag.tag),
      ['CAFÉ', 'Mixed CASE', 'Straße', '  知识库  '],
    );
    assert.equal(new Set(tags.map((tag) => tag.tag_normalized)).size, tags.length);

    assert.equal(normalizeKnowledgeTag('  ＣＡＦÉ  '), 'ｃａｆé');
    assert.equal(normalizeKnowledgeTag(' 知识库 '), '知识库');
    assert.equal(normalizeKnowledgeTag('  MiXeD  '), 'mixed');
    assert.equal(normalizeKnowledgeTag('Straße'), 'strasse');
    assert.equal(normalizeKnowledgeTag('STRASSE'), 'strasse');
    assert.equal(normalizeKnowledgeTag('ς'), 'σ');

    const knowledge = store.getChunkKnowledge(chunk.id);
    assert.equal(knowledge.summary.profile, 'local-qwen@3');
    assert.equal(knowledge.summary.model, 'qwen-tag-model');
    assert.ok(knowledge.claims.every((claim) => claim.profile === 'local-qwen@3'));
    assert.ok(knowledge.claims.every((claim) => claim.model === 'qwen-tag-model'));
    assert.ok(knowledge.tags.every((tag) => tag.profile === 'local-qwen@3'));
    assert.ok(knowledge.tags.every((tag) => tag.model === 'qwen-tag-model'));
  } finally {
    dispose(fixture);
  }
});

test('entity and relation projection persists, filters, and clears on retry', async () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    const text = 'Synthetic Alice works at Acme Corp. Synthetic Bob visits Berlin.';
    const { documentId } = await receiveAndParse(fixture, { text });
    const [chunk] = store.listChunks(documentId);
    assert.equal(store.listChunks(documentId).length, 1);

    const enricher = async () => ({
      summary: 'Synthetic entity summary',
      tags: ['People'],
      facts: [{
        text: 'Alice works at Acme Corp',
        evidence: 'Alice works at Acme Corp',
        confidence: 0.9,
      }],
      entities: [
        { name: '  Alice  ', type: 'person', evidence: 'Synthetic Alice', confidence: 0.8 },
        { name: 'Acme Corp', type: 'organization', evidence: 'Acme Corp' },
      ],
      relations: [{
        subject: 'Alice',
        predicate: 'works at',
        object: 'Acme Corp',
        evidence: 'Alice works at Acme Corp',
        confidence: 0.7,
      }],
    });

    const { outcome } = await runEnrich(fixture, documentId, enricher, {
      profile: 'local-qwen@4',
      model: 'qwen-entity-model',
    });
    assert.deepEqual(outcome, { documentId, processed: 1, succeeded: 1, failed: 0 });

    const entities = store.listKnowledgeEntities(documentId);
    assert.deepEqual(entities.map((entity) => entity.name), ['Alice', 'Acme Corp']);
    assert.deepEqual(entities.map((entity) => entity.name_normalized), ['alice', 'acme corp']);
    assert.deepEqual(entities.map((entity) => entity.ordinal), [0, 1]);
    assert.equal(entities[0].entity_type, 'person');
    assert.equal(entities[0].confidence, 0.8);
    assert.equal(entities[1].confidence, null);
    assert.equal(entities[0].evidence_sha256, textHash('Synthetic Alice').toString('hex'));
    assert.deepEqual(entities[0].locator, chunk.locator);
    assert.equal(entities[0].profile, 'local-qwen@4');
    assert.equal(entities[0].model, 'qwen-entity-model');
    assert.equal(entities[0].status, 'active');

    assert.equal(store.listKnowledgeEntities(documentId, { name: '  ALICE  ' }).length, 1);
    assert.equal(store.listKnowledgeEntities(documentId, { type: 'person' }).length, 1);
    assert.deepEqual(store.listKnowledgeEntities(documentId, { type: 'Person' }), []);
    assert.deepEqual(store.listKnowledgeEntities(documentId, { status: 'withdrawn' }), []);

    const relations = store.listKnowledgeRelations(documentId);
    assert.equal(relations.length, 1);
    assert.deepEqual([
      relations[0].subject_normalized,
      relations[0].predicate_normalized,
      relations[0].object_normalized,
    ], ['alice', 'works at', 'acme corp']);
    assert.equal(relations[0].evidence_sha256, textHash('Alice works at Acme Corp').toString('hex'));
    assert.deepEqual(relations[0].locator, chunk.locator);
    assert.equal(relations[0].status, 'active');
    assert.equal(store.listKnowledgeRelations(documentId, { subject: ' alice ' }).length, 1);
    assert.equal(store.listKnowledgeRelations(documentId, { predicate: 'WORKS AT' }).length, 1);
    assert.equal(store.listKnowledgeRelations(documentId, { object: 'ACME CORP' }).length, 1);
    assert.deepEqual(store.listKnowledgeRelations(documentId, { status: 'withdrawn' }), []);

    const knowledge = store.getChunkKnowledge(chunk.id);
    assert.equal(knowledge.entities.length, 2);
    assert.equal(knowledge.relations.length, 1);

    // A non-succeeded retry removes both structured projections with the rest.
    store.updateEnrichment(chunk.id, { errorCode: 'ENRICH_FAILED' }, { status: 'needs_review' });
    assert.deepEqual(store.listKnowledgeEntities(documentId), []);
    assert.deepEqual(store.listKnowledgeRelations(documentId), []);

    // A direct call with one unsafe entity invalidates the whole projection.
    store.updateEnrichment(chunk.id, {
      summary: 'unsafe projection',
      tags: ['unsafe'],
      facts: [{ text: 'unsafe claim', evidence: 'Synthetic Alice' }],
      entities: [{ name: 'http://evil.test', type: 'person', evidence: 'Synthetic Alice' }],
    }, { status: 'succeeded' });
    assert.equal(store.getChunkKnowledge(chunk.id).summary, null);
    assert.deepEqual(store.listKnowledgeClaims(documentId), []);
    assert.deepEqual(store.listKnowledgeTags(documentId), []);
    assert.deepEqual(store.listKnowledgeEntities(documentId), []);
    assert.deepEqual(store.listKnowledgeRelations(documentId), []);
  } finally {
    dispose(fixture);
  }
});

test('Qwen entity/relation validation is bounded, flat, and source-grounded', () => {
  const source = 'Synthetic Alice works at Acme Corp in Berlin.';
  const base = {
    summary: 'Synthetic validation summary',
    tags: ['validation'],
    facts: [{ text: 'Synthetic fact', evidence: 'Synthetic Alice' }],
  };

  const absent = validateEnrichment(base, source);
  assert.equal(Object.hasOwn(absent, 'entities'), false);
  assert.equal(Object.hasOwn(absent, 'relations'), false);

  const value = validateEnrichment({
    ...base,
    entities: [
      { name: '  Alice  ', type: 'person', evidence: 'Synthetic Alice' },
      { name: 'Acme Corp', type: 'organization', evidence: 'Acme Corp', confidence: 0.5 },
    ],
    relations: [{
      subject: 'Alice',
      predicate: ' works at ',
      object: 'Acme Corp',
      evidence: 'Alice works at Acme Corp',
    }],
  }, source);
  assert.deepEqual(value.entities.map((entity) => entity.name), ['Alice', 'Acme Corp']);
  assert.equal(value.entities[0].confidence, null);
  assert.equal(value.entities[1].confidence, 0.5);
  assert.equal(value.relations[0].predicate, 'works at');
  assert.equal(value.relations[0].confidence, null);

  assert.deepEqual(validateKnowledgeEntities([
    { name: 'Alice', type: 'person', evidence: 'Synthetic Alice' },
  ], source).map((entity) => entity.name), ['Alice']);
  assert.deepEqual(validateKnowledgeRelations([
    {
      subject: 'Alice',
      predicate: 'works at',
      object: 'Acme Corp',
      evidence: 'Alice works at Acme Corp',
    },
  ], source).map((relation) => relation.object), ['Acme Corp']);
  assert.deepEqual(validateEnrichment({ ...base, entities: [], relations: [] }, source).entities, []);

  assert.throws(
    () => validateEnrichment({ ...base, entities: {} }, source),
    /entities must be an array/,
  );
  assert.throws(
    () => validateEnrichment({
      ...base,
      entities: Array.from({ length: 51 }, () => ({
        name: 'Alice',
        type: 'person',
        evidence: 'Synthetic Alice',
      })),
    }, source),
    /at most 50/,
  );
  assert.throws(
    () => validateEnrichment({
      ...base,
      entities: [{ name: 'http://evil.test', type: 'person', evidence: 'Synthetic Alice' }],
    }, source),
    /external URI/,
  );
  assert.throws(
    () => validateEnrichment({
      ...base,
      entities: [{ name: 'bad\u0000name', type: 'person', evidence: 'Synthetic Alice' }],
    }, source),
    /control characters/,
  );
  assert.throws(
    () => validateEnrichment({
      ...base,
      entities: [{ name: 'Alice', type: 'person', evidence: 'not in source' }],
    }, source),
    /exact source substring/,
  );
  assert.throws(
    () => validateEnrichment({
      ...base,
      relations: [{
        subject: 'Alice',
        predicate: 'x'.repeat(121),
        object: 'Acme Corp',
        evidence: 'Synthetic Alice',
      }],
    }, source),
    /exceeds 120 characters/,
  );
  assert.throws(
    () => validateEnrichment({
      ...base,
      relations: [{
        subject: 'Alice',
        predicate: 'works at',
        object: '',
        evidence: 'Synthetic Alice',
      }],
    }, source),
    /must not be empty/,
  );
  assert.throws(
    () => validateEnrichment({
      ...base,
      entities: [{
        name: 'Alice',
        type: { nested: true },
        evidence: 'Synthetic Alice',
      }],
    }, source),
    /must not be an object or array/,
  );
});
