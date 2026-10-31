import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  chunkBlocks,
  FileStore,
  createParserRegistry,
  validateParserResult,
} from '../src/index.js';

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'umem-files-parser-test-'));
}

test('parser registry normalizes keys and validates registration shape', () => {
  const registry = createParserRegistry();
  const parse = () => ({ blocks: [] });

  assert.equal(registry.register({
    name: 'demo',
    version: 2,
    mime: 'Application/X-Demo',
    extensions: ['DEMO', '.Case'],
    parse,
  }), registry);
  assert.equal(registry.resolve({ mime: 'application/x-demo' }), parse);
  assert.equal(registry.resolve({ fileName: 'FILE.CASE' }), parse);
  assert.equal(registry.resolve({ mime: 'application/unknown', fileName: 'file.unknown' }), null);

  const entry = registry.resolveEntry({ mime: 'APPLICATION/X-DEMO' });
  assert.equal(entry.name, 'demo');
  assert.equal(entry.version, '2');
  assert.deepEqual(entry.extensions, ['.demo', '.case']);

  assert.throws(() => registry.register({ mime: 'x/y' }), /parse must be a function/);
  assert.throws(() => registry.register({ mime: 'x/y', extensions: 'no', parse }), /extensions must be an array/);
  assert.throws(() => registry.register({ parse }), /must register a mime/);
  assert.throws(() => registry.register({ mime: 'not-a-mime', parse }), /type\/subtype/);
});

test('parser result validation rejects malformed blocks, locators, and diagnostics', () => {
  assert.equal(validateParserResult({ blocks: [] }).blocks.length, 0);
  assert.throws(() => validateParserResult(null), /must be an object/);
  assert.throws(() => validateParserResult({}), /blocks/);
  assert.throws(() => validateParserResult({ blocks: [{ text: 1 }] }), /has no text/);
  assert.throws(() => validateParserResult({ blocks: [{ text: 'x', locator: 'page' }] }), /locator must be an object/);
  assert.throws(() => validateParserResult({ blocks: [], diagnostics: [] }), /diagnostics must be an object/);
  assert.throws(
    () => validateParserResult({ blocks: [{ text: 'x', ocrConfidence: 1.2 }] }),
    /ocrConfidence must be in \[0, 1\]/,
  );
});

test('overlap chunks retain every contributing block locator', () => {
  const blocks = [
    { ordinal: 0, text: 'A'.repeat(2000), locator: { block: 0 } },
    { ordinal: 1, text: 'B'.repeat(2000), locator: { block: 1 } },
  ];
  const chunks = chunkBlocks(blocks);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[1].firstBlock, 0);
  assert.deepEqual(chunks[1].locator.blocks, [{ block: 0 }, { block: 1 }]);
  assert.equal(chunks[1].locator.overlapFromPrevious, true);
  assert.match(chunks[1].text, /^A+\nB+$/);
});

test('parser artifact kind cannot escape storageRoot', () => {
  const root = tempRoot();
  const store = new FileStore({ dbPath: join(root, 'files.db'), storageRoot: join(root, 'objects') });
  const marker = `escaped_${process.pid}_${Date.now()}`;
  try {
    store.registerParser({
      extensions: ['.escape'],
      parse: () => ({ kind: `../../../../${marker}`, blocks: [{ text: 'synthetic' }] }),
    });
    assert.throws(
      () => store.ingestText({ originalName: 'synthetic.escape', text: 'synthetic' }),
      /artifact kind must be a safe identifier/,
    );
    assert.equal(existsSync(join(root, '..', `${marker}-v1.json`)), false);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM file_document').get().count, 0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('custom parser commits blocks with locators and diagnostics through the registry', () => {
  const root = tempRoot();
  const store = new FileStore({ dbPath: join(root, 'files.db'), storageRoot: join(root, 'objects') });
  try {
    const calls = [];
    store.registerParser({
      name: 'synthetic-markup',
      version: '2',
      mime: 'application/x-umem-synthetic',
      extensions: ['.demo'],
      parse(input) {
        calls.push(input);
        return {
          blocks: [
            {
              ordinal: 0,
              blockType: 'heading',
              text: '合成标题',
              locator: { page: 1, section: 'intro' },
              metadata: { synthetic: true },
            },
            {
              ordinal: 1,
              blockType: 'paragraph',
              text: '这是合成正文，不包含真实敏感信息。',
              locator: { page: 1, paragraph: 2 },
            },
          ],
          diagnostics: { fixture: 'synthetic', byteLength: input.bytes.length },
        };
      },
    });

    const source = join(root, 'sample.demo');
    const sourceBytes = Buffer.from('synthetic bytes for parser contract', 'utf8');
    writeFileSync(source, sourceBytes);
    const result = store.ingestFile({ sourcePath: source, ownerScope: 'lab', sensitivity: 1 });

    assert.equal(result.status, 'committed');
    assert.equal(result.blockCount, 2);
    assert.equal(result.chunkCount, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].fileName, 'sample.demo');
    assert.equal(calls[0].mime, 'application/octet-stream');
    assert.equal(calls[0].documentId, result.documentId);
    assert.deepEqual(calls[0].bytes, sourceBytes);

    const document = store.getDocument(result.documentId);
    assert.equal(document.parser_profile, 'synthetic-markup@2');
    assert.equal(document.status, 'committed');

    const artifact = JSON.parse(readFileSync(
      join(root, 'objects', 'artifacts', result.documentId, 'normalized-v1.json'),
      'utf8',
    ));
    assert.equal(artifact.parserName, 'synthetic-markup');
    assert.equal(artifact.parserVersion, '2');
    assert.deepEqual(
      artifact.blocks.map((block) => ({
        ordinal: block.ordinal,
        blockType: block.blockType,
        locator: block.locator,
        metadata: block.metadata,
      })),
      [
        { ordinal: 0, blockType: 'heading', locator: { page: 1, section: 'intro' }, metadata: { synthetic: true } },
        { ordinal: 1, blockType: 'paragraph', locator: { page: 1, paragraph: 2 }, metadata: {} },
      ],
    );
    assert.deepEqual(artifact.diagnostics, { fixture: 'synthetic', byteLength: sourceBytes.length });

    const chunks = store.listChunks(result.documentId);
    assert.equal(chunks.length, 1);
    assert.deepEqual(chunks[0].locator.blocks, [{ page: 1, section: 'intro' }, { page: 1, paragraph: 2 }]);

    const hits = store.search('合成正文');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].document_id, result.documentId);
    assert.deepEqual(hits[0].locator, chunks[0].locator);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('store rejects malformed parser output before committing', () => {
  const root = tempRoot();
  const store = new FileStore({ dbPath: join(root, 'files.db'), storageRoot: join(root, 'objects') });
  try {
    store.registerParser({
      extensions: ['.bad'],
      parse: () => ({ blocks: [{ text: 'synthetic', locator: 'not-an-object' }] }),
    });

    assert.throws(
      () => store.ingestText({ originalName: 'broken.bad', text: 'synthetic' }),
      /locator must be an object/,
    );
    assert.deepEqual(store.search('synthetic'), []);

    const recovered = store.ingestText({ originalName: 'recovered.txt', text: 'synthetic plain text' });
    assert.equal(recovered.status, 'committed');
    assert.equal(store.search('synthetic').length, 1);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
