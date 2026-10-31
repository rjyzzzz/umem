import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { FileStore, createFilePlugin } from '../src/index.js';

function fixture(options = {}) {
  mkdirSync(join(process.cwd(), 'work'), { recursive: true });
  const root = mkdtempSync(join(process.cwd(), 'work', 'umem-files-synonym-test-'));
  const store = new FileStore({
    dbPath: join(root, 'files.db'),
    storageRoot: join(root, 'objects'),
    ...options,
  });
  return { root, store };
}

function dispose(value) {
  value.store.close();
  rmSync(value.root, { recursive: true, force: true });
}

test('ordinary FTS stays unchanged while explicit expansion finds a Chinese alias', () => {
  const value = fixture();
  try {
    const { store } = value;
    store.registerSynonymGroup({
      groupId: 'education',
      ownerScope: 'alpha',
      language: 'zh',
      domain: 'education',
      terms: ['大学生创新项目', '大创计划', '创新创业项目'],
    });
    const alias = store.ingestText({
      ownerScope: 'alpha',
      originalName: 'alias.txt',
      text: '合成材料：大创计划申报指南。',
    });
    assert.deepEqual(store.search('大学生创新项目', { ownerScope: 'alpha' }), []);
    const expanded = store.expandSynonyms('大学生创新项目', {
      ownerScope: 'alpha',
      domain: 'education',
    });
    assert.deepEqual(expanded.expandedTerms, ['大创计划', '创新创业项目']);
    const hits = store.search('大学生创新项目', {
      ownerScope: 'alpha',
      domain: 'education',
      expandSynonyms: true,
    });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].document_id, alias.documentId);
    assert.equal(hits[0].match_source, 'synonym');
    assert.deepEqual(hits[0].match_sources, ['synonym']);
    assert.deepEqual(hits[0].matched_terms, ['大创计划']);
  } finally {
    dispose(value);
  }
});

test('English aliases use NFC/case normalization and preserve canonical term priority', () => {
  const value = fixture();
  try {
    const { store } = value;
    store.registerSynonymGroup({
      groupId: 'ai',
      ownerScope: 'alpha',
      terms: ['Artificial Intelligence', { term: 'AI', weight: 0.4 }],
    });
    const alias = store.ingestText({
      ownerScope: 'alpha',
      originalName: 'alias.txt',
      text: 'AI systems are synthetic.',
    });
    const original = store.ingestText({
      ownerScope: 'alpha',
      originalName: 'original.txt',
      text: 'Artificial Intelligence systems are synthetic.',
    });
    const expansion = store.expandSynonyms('aRtIfIcIaL iNtElLiGeNcE', { ownerScope: 'alpha' });
    assert.deepEqual(expansion.terms.map((term) => term.normalizedTerm), [
      'artificial intelligence',
      'ai',
    ]);
    const hits = store.search('aRtIfIcIaL iNtElLiGeNcE', {
      ownerScope: 'alpha',
      expandSynonyms: true,
    });
    assert.deepEqual(hits.map((hit) => hit.document_id), [original.documentId, alias.documentId]);
    assert.equal(hits[0].match_source, 'original');
    assert.equal(hits[1].match_source, 'synonym');
  } finally {
    dispose(value);
  }
});

test('synonym weights affect deterministic ordering and duplicate terms/groups are removed', () => {
  const value = fixture();
  try {
    const { store } = value;
    store.registerSynonymGroup({
      groupId: 'one',
      ownerScope: 'alpha',
      terms: [
        'primary',
        { term: 'Low Alias', weight: 0.2 },
        { term: 'HIGH ALIAS', weight: 0.9 },
        'high alias',
      ],
    });
    store.registerSynonymGroup({
      groupId: 'two',
      ownerScope: 'alpha',
      terms: ['primary', 'High Alias', 'other alias'],
    });
    const high = store.ingestText({ ownerScope: 'alpha', originalName: 'high.txt', text: 'HIGH ALIAS source.' });
    const low = store.ingestText({ ownerScope: 'alpha', originalName: 'low.txt', text: 'Low Alias source.' });
    const expansion = store.expandSynonyms('primary', { ownerScope: 'alpha' });
    assert.deepEqual(expansion.expandedTerms, ['HIGH ALIAS', 'other alias', 'Low Alias']);
    const limited = store.expandSynonyms('primary', {
      ownerScope: 'alpha',
      maxGroups: 1,
      maxTerms: 1,
    });
    assert.deepEqual(limited.expandedTerms, ['HIGH ALIAS']);
    assert.equal(limited.truncated, true);
    const hits = store.search('primary', { ownerScope: 'alpha', expandSynonyms: true });
    assert.deepEqual(hits.map((hit) => hit.document_id), [high.documentId, low.documentId]);
    assert.equal(hits[0].synonym_weight, 0.9);
    assert.equal(hits[1].synonym_weight, 0.2);
  } finally {
    dispose(value);
  }
});

test('ownerScope isolates synonym expansion in compatibility and strict modes', () => {
  const loose = fixture();
  try {
    const { store } = loose;
    store.registerSynonymGroup({ groupId: 'project', ownerScope: 'alpha', terms: ['canonical', 'alpha alias'] });
    store.registerSynonymGroup({ groupId: 'project', ownerScope: 'beta', terms: ['canonical', 'beta alias'] });
    store.registerSynonymGroup({ groupId: 'colon-scope', ownerScope: 'group:1', terms: ['canonical', 'group alias'] });
    const alpha = store.ingestText({ ownerScope: 'alpha', originalName: 'a.txt', text: 'alpha alias only' });
    const beta = store.ingestText({ ownerScope: 'beta', originalName: 'b.txt', text: 'beta alias only' });
    assert.deepEqual(store.expandSynonyms('canonical', { ownerScope: 'alpha' }).expandedTerms, ['alpha alias']);
    assert.deepEqual(store.expandSynonyms('canonical', { ownerScope: 'beta' }).expandedTerms, ['beta alias']);
    assert.deepEqual(store.expandSynonyms('canonical').expandedTerms, []);
    assert.deepEqual(store.expandSynonyms('canonical', { ownerScope: 'group:1' }).expandedTerms, ['group alias']);
    assert.deepEqual(store.search('canonical', { ownerScope: 'alpha', expandSynonyms: true }).map((hit) => hit.document_id), [alpha.documentId]);
    assert.deepEqual(store.search('canonical', { ownerScope: 'beta', expandSynonyms: true }).map((hit) => hit.document_id), [beta.documentId]);
  } finally {
    dispose(loose);
  }

  const strict = fixture({ requireOwnerScope: true });
  try {
    const { store } = strict;
    assert.throws(() => store.registerSynonymGroup({ terms: ['a', 'b'] }), (error) => error.code === 'OWNER_SCOPE_REQUIRED');
    assert.throws(() => store.listSynonymGroups(), (error) => error.code === 'OWNER_SCOPE_REQUIRED');
    assert.throws(() => store.expandSynonyms('a'), (error) => error.code === 'OWNER_SCOPE_REQUIRED');
    assert.throws(() => store.search('a', { expandSynonyms: true }), (error) => error.code === 'OWNER_SCOPE_REQUIRED');
    store.registerSynonymGroup({ groupId: 'strict', ownerScope: 'alpha', terms: ['a', 'alpha alias'] });
    store.registerSynonymGroup({ groupId: 'strict', ownerScope: 'beta', terms: ['a', 'beta alias'] });
    const alpha = store.ingestText({ ownerScope: 'alpha', originalName: 'a.txt', text: 'alpha alias only' });
    const beta = store.ingestText({ ownerScope: 'beta', originalName: 'b.txt', text: 'beta alias only' });
    assert.deepEqual(store.search('a', { ownerScope: 'alpha', expandSynonyms: true }).map((hit) => hit.document_id), [alpha.documentId]);
    assert.deepEqual(store.search('a', { ownerScope: 'beta', expandSynonyms: true }).map((hit) => hit.document_id), [beta.documentId]);
  } finally {
    dispose(strict);
  }
});

test('unsafe synonym values are rejected and FTS syntax in a query stays literalized', () => {
  const value = fixture();
  try {
    const { store } = value;
    for (const bad of [
      ['safe', '" OR *'],
      ['safe', 'field:value'],
      ['safe', 'https://example.test/alias'],
      ['safe', '<script>alert(1)</script>'],
      ['safe', 'bad\u0000term'],
      ['safe', 'x'.repeat(257)],
      ['safe', '   '],
    ]) {
      assert.throws(
        () => store.registerSynonymGroup({ groupId: `bad-${bad[1].length}`, ownerScope: 'alpha', terms: bad }),
        (error) => ['SYNONYM_TEXT_UNSAFE', 'SYNONYM_TERM_TOO_LONG', 'SYNONYM_TERM_EMPTY'].includes(error.code),
      );
    }
    const result = store.ingestText({ ownerScope: 'alpha', originalName: 'safe.txt', text: 'safe synthetic marker' });
    assert.doesNotThrow(() => store.search('safe" OR * (secret:url) https://example.test/<script>', { ownerScope: 'alpha' }));
    assert.deepEqual(store.search('secret:url', { ownerScope: 'alpha' }), []);
    assert.equal(store.getDocument(result.documentId).owner_scope, 'alpha');
  } finally {
    dispose(value);
  }
});

test('replace/delete are versioned and purge removes documents without deleting vocabulary', () => {
  const value = fixture();
  try {
    const { store } = value;
    const first = store.registerSynonymGroup({
      groupId: 'lifecycle',
      ownerScope: 'alpha',
      domain: 'education',
      terms: ['canonical', 'old alias'],
    });
    const second = store.replaceSynonymGroup({
      groupId: 'lifecycle',
      ownerScope: 'alpha',
      domain: 'education',
      terms: ['canonical', 'new alias'],
    });
    assert.equal(first.version, 1);
    assert.equal(second.version, 2);
    assert.deepEqual(store.expandSynonyms('canonical', { ownerScope: 'alpha' }).expandedTerms, ['new alias']);
    const document = store.ingestText({ ownerScope: 'alpha', originalName: 'alias.txt', text: 'new alias source' });
    assert.equal(store.search('canonical', { ownerScope: 'alpha', expandSynonyms: true }).length, 1);
    assert.equal(store.purgeDocument(document.documentId).status, 'purged');
    assert.deepEqual(store.search('canonical', { ownerScope: 'alpha', expandSynonyms: true }), []);
    assert.deepEqual(store.expandSynonyms('canonical', { ownerScope: 'alpha' }).expandedTerms, ['new alias']);
    assert.deepEqual(store.deleteSynonymGroup('lifecycle', { ownerScope: 'alpha' }), {
      groupId: 'lifecycle', ownerScope: 'alpha', deleted: true,
    });
    assert.deepEqual(store.expandSynonyms('canonical', { ownerScope: 'alpha' }).expandedTerms, []);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM file_audit WHERE action LIKE 'synonym.%'").get().count, 3);
  } finally {
    dispose(value);
  }
});

test('createFilePlugin exposes synonym APIs without changing old search calls', () => {
  const value = fixture();
  const plugin = createFilePlugin({
    dbPath: join(value.root, 'plugin.db'),
    storageRoot: join(value.root, 'plugin-objects'),
  });
  try {
    assert.equal(typeof plugin.registerSynonymGroup, 'function');
    assert.equal(typeof plugin.expandSynonyms, 'function');
    plugin.registerSynonymGroup({ terms: ['canonical', 'alias'] });
    plugin.ingestText({ originalName: 'plugin.txt', text: 'alias source' });
    assert.equal(plugin.search('canonical').length, 0);
    assert.equal(plugin.search('canonical', { expandSynonyms: true }).length, 1);
  } finally {
    plugin.close();
    dispose(value);
  }
});
