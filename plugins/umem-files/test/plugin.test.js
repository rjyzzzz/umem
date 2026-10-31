import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileStore,
  createFilePlugin,
  createTeamFilePlugin,
  createJobRunner,
  createQwenEnricher,
  isLocalEndpoint,
  validateEnrichment,
} from '../src/index.js';

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'umem-files-test-'));
}

test('ingests synthetic text, writes artifact sidecar, and searches Chinese bigrams', () => {
  const root = tempRoot();
  const store = new FileStore({ dbPath: join(root, 'files.db'), storageRoot: join(root, 'objects') });
  try {
    const result = store.ingestText({
      originalName: 'synthetic.txt',
      text: '这是一个合成文档。\n它只用于离线测试。',
      sensitivity: 3,
    });
    assert.equal(result.status, 'committed');
    assert.equal(result.chunkCount, 1);
    const document = store.getDocument(result.documentId);
    assert.equal(document.status, 'committed');
    assert.equal(document.sensitivity, 3);
    const hits = store.search('合成文档');
    assert.equal(hits.length, 1);
    assert.match(hits[0].text, /合成文档/);
    const artifact = readFileSync(join(root, 'objects', 'artifacts', result.documentId, 'normalized-v1.json'), 'utf8');
    assert.match(artifact, /合成文档/);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('same bytes and owner are idempotent', () => {
  const root = tempRoot();
  const store = new FileStore({ dbPath: join(root, 'files.db'), storageRoot: join(root, 'objects') });
  try {
    const first = store.ingestText({ originalName: 'same.txt', ownerScope: 'lab', text: 'same synthetic content' });
    const second = store.ingestText({ originalName: 'renamed.txt', ownerScope: 'lab', text: 'same synthetic content' });
    assert.equal(second.deduped, true);
    assert.equal(second.documentId, first.documentId);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('active content and archives fail closed before parsing', () => {
  const root = tempRoot();
  const store = new FileStore({ dbPath: join(root, 'files.db'), storageRoot: join(root, 'objects') });
  try {
    assert.deepEqual(store.ingestText({ originalName: 'macro.xlsm', text: 'x' }), {
      status: 'rejected',
      reason: 'ACTIVE_CONTENT_UNSUPPORTED',
      documentId: null,
    });
    assert.equal(store.ingestText({ originalName: 'archive.zip', text: 'x' }).reason, 'ARCHIVE_OR_OLE_REQUIRES_SANDBOX');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('createFilePlugin exposes the receive-parse-enrich-query-purge path', async () => {
  const root = tempRoot();
  const files = createFilePlugin({
    dbPath: join(root, 'nested', 'state', 'files.db'),
    storageRoot: join(root, 'objects'),
  });
  try {
    assert.equal(typeof files.registerParser, 'function');
    assert.equal(typeof files.createParseHandler, 'function');
    assert.equal(typeof files.createEnrichHandler, 'function');
    assert.equal(typeof files.search, 'function');
    assert.equal(typeof files.listKnowledgeClaims, 'function');
    assert.equal(typeof files.purgeDocument, 'function');

    const received = files.receiveBytes({
      bytes: Buffer.from('synthetic source bytes', 'utf8'),
      originalName: 'synthetic-policy.custom',
      ownerScope: 'plugin-api',
      sensitivity: 3,
    });
    assert.equal(received.status, 'received');
    assert.equal(received.deduped, false);
    assert.equal(typeof received.documentId, 'string');

    assert.equal(files.registerParser({
      name: 'synthetic-custom',
      version: '1',
      extensions: ['.custom'],
      parse({ fileName }) {
        return {
          blocks: [{
            ordinal: 0,
            blockType: 'paragraph',
            text: '合成库存策略：Alice 负责库存盘点。',
            locator: { fileName },
          }],
          diagnostics: { synthetic: true },
        };
      },
    }), files);

    files.enqueueJob(received.documentId, 'parse', `parse:${received.documentId}`);
    const parseRunner = createJobRunner({
      store: files.store,
      handlers: { parse: files.createParseHandler() },
    });
    const parsed = await parseRunner.runOnce();
    assert.equal(parsed.status, 'committed');

    const hits = files.search('库存', { ownerScope: 'plugin-api', maxSensitivity: 3 });
    assert.equal(hits.length, 1);
    assert.match(hits[0].text, /库存盘点/);

    const enricher = async () => ({
      summary: '合成摘要',
      tags: ['inventory'],
      facts: [{
        text: 'Alice 负责库存盘点',
        evidence: 'Alice 负责库存盘点',
        confidence: 0.9,
      }],
    });
    files.enqueueJob(received.documentId, 'enrich', `enrich:${received.documentId}`);
    const enrichRunner = createJobRunner({
      store: files.store,
      handlers: { enrich: files.createEnrichHandler({ enricher }) },
    });
    const enriched = await enrichRunner.runOnce();
    assert.deepEqual(enriched, { documentId: received.documentId, processed: 1, succeeded: 1, failed: 0 });

    const claims = files.listKnowledgeClaims(received.documentId, { status: 'active' });
    assert.equal(claims.length, 1);
    assert.equal(claims[0].evidence_text, 'Alice 负责库存盘点');
    const chunkKnowledge = files.getChunkKnowledge(hits[0].id);
    assert.equal(chunkKnowledge.summaryText, '合成摘要');
    assert.deepEqual(files.listKnowledgeEntities(received.documentId), []);

    const purged = files.purgeDocument(received.documentId, { actor: 'plugin-test' });
    assert.equal(purged.status, 'purged');
    assert.deepEqual(files.search('库存'), []);
    assert.equal(files.getDocument(received.documentId), null);
  } finally {
    files.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('createTeamFilePlugin always enables owner scope isolation', () => {
  const root = tempRoot();
  const files = createTeamFilePlugin({
    dbPath: join(root, 'files.db'),
    storageRoot: join(root, 'objects'),
  });
  try {
    assert.equal(files.store.requireOwnerScope, true);
    assert.throws(() => createTeamFilePlugin({ requireOwnerScope: false }), /requireOwnerScope=true/);
    assert.throws(() => files.search('anything'), (error) => error.code === 'OWNER_SCOPE_REQUIRED');
  } finally {
    files.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Qwen endpoint and evidence validation are local-first and source-grounded', async () => {
  assert.equal(isLocalEndpoint('http://127.0.0.1:8000/v1/chat/completions'), true);
  assert.equal(isLocalEndpoint('https://example.com/v1/chat/completions'), false);
  assert.equal(isLocalEndpoint('http://127.0.0.1.evil.example/v1'), false);
  assert.equal(isLocalEndpoint('http://10.evil.example/v1'), false);
  assert.equal(isLocalEndpoint('http://192.168.evil.example/v1'), false);
  assert.equal(isLocalEndpoint('http://172.16.0.1:8000/v1'), true);
  assert.equal(isLocalEndpoint('http://172.32.0.1:8000/v1'), false);
  assert.equal(isLocalEndpoint('http://[::1]:8000/v1'), true);
  assert.equal(isLocalEndpoint('http://10.0.0.1:8000/v1'), true);
  assert.throws(() => createQwenEnricher({ endpoint: 'https://example.com/v1' }), /loopback or private/);
  assert.throws(() => validateEnrichment({ facts: [{ text: 'bad', evidence: 'missing' }] }, 'source text'), /exact source substring/);

  let request;
  let requestOptions;
  const enrich = createQwenEnricher({
    endpoint: 'http://127.0.0.1:8000/v1/chat/completions',
    fetchImpl: async (_url, options) => {
      requestOptions = options;
      request = JSON.parse(options.body);
      return {
        ok: true,
        async json() {
          return { choices: [{ message: { content: '{"summary":"ok","tags":["test"],"facts":[{"text":"事实","evidence":"source text","confidence":0.9}]}' } }] };
        },
      };
    },
  });
  const value = await enrich({ text: 'source text', locator: { block: 0 } });
  assert.equal(value.facts[0].evidence, 'source text');
  assert.equal(requestOptions.redirect, 'error');
  assert.equal(request.messages[1].role, 'user');
  assert.match(request.messages[1].content, /source text/);
  assert.equal(request.messages[1].content.includes('locator'), false);
  assert.equal(request.messages[1].content.includes('fileName'), false);
});
