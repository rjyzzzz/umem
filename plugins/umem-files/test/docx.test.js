import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileStore,
  createDocxTextParser,
  createEnrichHandler,
  createJobRunner,
  createParseHandler,
  detectMime,
  extractDocxBlocks,
} from '../src/index.js';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PART = 'word/document.xml';

// Synthetic bytes with only a ZIP local-file signature. The injected fake ZIP
// never reads them, and the tests never create or open a real archive.
const ZIP_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00]);

const DOCUMENT_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>合成报告</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>第一章 &amp; 概述</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:instrText>EVIL_FIELD_INSTRUCTION()</w:instrText></w:r>
      <w:r><w:t xml:space="preserve">正文包含 &lt;标签&gt; 与 &#20320;&#x597d;。</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="4000"/></w:tblGrid>
      <w:tr>
        <w:tc><w:p><w:r><w:t>姓名</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>值</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>合成</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>&amp; 实体</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p><w:r><w:t>结束段落</w:t></w:r></w:p>
  </w:body>
</w:document>`;

function createFakeZip(documentXml = DOCUMENT_XML, options = {}) {
  const calls = { loadAsync: [], file: [], async: [] };
  const archive = {
    file(name) {
      calls.file.push(name);
      if (options.missing) return null;
      return {
        async(type) {
          calls.async.push(type);
          if (options.readError) throw options.readError;
          return documentXml;
        },
      };
    },
  };
  const zip = {
    async loadAsync(bytes) {
      calls.loadAsync.push(bytes);
      if (options.loadError) throw options.loadError;
      return archive;
    },
  };
  return { zip, calls };
}

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'umem-files-docx-test-'));
}

function createFixture() {
  const root = tempRoot();
  const clock = { value: 1_000 };
  const store = new FileStore({
    dbPath: join(root, 'files.db'),
    storageRoot: join(root, 'objects'),
    now: () => clock.value,
  });
  return { root, clock, store };
}

function dispose(fixture) {
  fixture.store.close();
  rmSync(fixture.root, { recursive: true, force: true });
}

async function runParser(fixture, documentId) {
  const { store, clock } = fixture;
  const job = store.enqueueJob(documentId, 'parse', `parse:${documentId}`);
  clock.value = 2_000;
  const runner = createJobRunner({
    store,
    now: () => clock.value,
    leaseMs: 5_000,
    handlers: { parse: createParseHandler({ store }) },
  });
  return { job, outcome: await runner.runOnce() };
}

test('extractDocxBlocks preserves headings, paragraphs, tables, entities, and locators', () => {
  const blocks = extractDocxBlocks(DOCUMENT_XML);

  assert.deepEqual(blocks.map((block) => ({
    blockType: block.blockType,
    text: block.text,
    locator: block.locator,
  })), [
    {
      blockType: 'heading',
      text: '合成报告',
      locator: { part: PART, paragraph: 1 },
    },
    {
      blockType: 'heading',
      text: '第一章 & 概述',
      locator: { part: PART, paragraph: 2 },
    },
    {
      blockType: 'paragraph',
      text: '正文包含 <标签> 与 你好。',
      locator: { part: PART, paragraph: 3 },
    },
    {
      blockType: 'table-row',
      text: '姓名\t值',
      locator: { part: PART, table: 1, row: 1, cells: [1, 2] },
    },
    {
      blockType: 'table-row',
      text: '合成\t& 实体',
      locator: { part: PART, table: 1, row: 2, cells: [1, 2] },
    },
    {
      blockType: 'paragraph',
      text: '结束段落',
      locator: { part: PART, paragraph: 4 },
    },
  ]);
  assert.equal(blocks.some((block) => block.text.includes('EVIL_FIELD_INSTRUCTION')), false);
});

test('extractDocxBlocks fails closed on malformed XML and unsupported declarations', () => {
  assert.throws(() => extractDocxBlocks(''), /empty/);
  assert.throws(() => extractDocxBlocks(Buffer.from('<w:document/>')), /must be a string/);
  assert.throws(
    () => extractDocxBlocks('<w:document><w:p><w:t>unterminated'),
    /unclosed element/,
  );
  assert.throws(
    () => extractDocxBlocks('<w:document></w:p>'),
    /closes w:document with w:p/,
  );
  assert.throws(
    () => extractDocxBlocks('<w:document><w:p><w:t>one</w:t></w:p><w:p/></w:document><extra/>'),
    /more than one root/,
  );
  assert.throws(
    () => extractDocxBlocks('<!DOCTYPE w:document [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:document/>'),
    /DOCTYPE\/ENTITY|declarations/,
  );
  assert.throws(
    () => extractDocxBlocks('<w:document><w:p><w:t>&unknown;</w:t></w:p></w:document>'),
    /unsupported entity/,
  );
  assert.throws(
    () => extractDocxBlocks('<w:document><w:p><w:t>&amp</w:t></w:p></w:document>'),
    /unterminated entity/,
  );
  assert.throws(
    () => extractDocxBlocks('<w:document><w:p><w:t>&#xD800;</w:t></w:p></w:document>'),
    /invalid character reference/,
  );
});

test('createDocxTextParser validates injection and uses the async document-part API', async () => {
  assert.throws(() => createDocxTextParser(), /JSZip-like zip with loadAsync/);
  assert.throws(() => createDocxTextParser({ zip: {} }), /loadAsync/);

  const fake = createFakeZip();
  const parser = createDocxTextParser({ zip: fake.zip, name: 'synthetic-docx', version: '2' });

  assert.equal(parser.name, 'synthetic-docx');
  assert.equal(parser.version, '2');
  assert.equal(parser.mime, DOCX_MIME);
  assert.deepEqual(parser.extensions, ['.docx']);

  const result = await parser.parse({
    bytes: ZIP_BYTES,
    fileName: 'synthetic.docx',
    mime: DOCX_MIME,
    documentId: 'synthetic-document',
  });

  assert.deepEqual(fake.calls.loadAsync, [ZIP_BYTES]);
  assert.deepEqual(fake.calls.file, [PART]);
  assert.deepEqual(fake.calls.async, ['string']);
  assert.equal(result.parserName, 'synthetic-docx');
  assert.equal(result.parserVersion, '2');
  assert.equal(result.blocks.length, 6);
  assert.deepEqual(result.diagnostics, {
    format: 'docx',
    part: PART,
    blockCount: 6,
    paragraphCount: 4,
    tableCount: 1,
    tableRowCount: 2,
    textFound: true,
    adapter: 'synthetic-docx',
  });
});

test('missing document.xml, unreadable ZIP input, and malformed XML fail explicitly', async () => {
  const missing = createDocxTextParser({ zip: createFakeZip(null, { missing: true }).zip });
  await assert.rejects(
    missing.parse({ bytes: ZIP_BYTES }),
    /word\/document\.xml/,
  );

  const unreadable = createDocxTextParser({
    zip: createFakeZip(null, { loadError: new Error('synthetic zip failure') }).zip,
  });
  await assert.rejects(
    unreadable.parse({ bytes: ZIP_BYTES }),
    /ZIP container could not be opened/,
  );

  const malformed = createDocxTextParser({
    zip: createFakeZip('<w:document><w:p><w:t>broken').zip,
  });
  await assert.rejects(
    malformed.parse({ bytes: ZIP_BYTES }),
    /unclosed element/,
  );

  const badType = createDocxTextParser({ zip: createFakeZip(Buffer.from('<w:document/>')).zip });
  await assert.rejects(
    badType.parse({ bytes: ZIP_BYTES }),
    /is not text/,
  );
});

test('DOCX bytes are detected as OOXML, then parse async to committed FTS without enrichment', async () => {
  const fixture = createFixture();
  const { store, root } = fixture;
  try {
    let enricherCalls = 0;
    const fake = createFakeZip();
    store.registerParser(createDocxTextParser({
      zip: fake.zip,
      name: 'synthetic-docx',
      version: '2',
    }));

    const received = store.receiveBytes({
      bytes: ZIP_BYTES,
      originalName: 'synthetic.docx',
      ownerScope: 'lab',
      sensitivity: 1,
    });
    assert.equal(received.status, 'received');
    assert.equal(received.deduped, false);
    const document = store.getDocument(received.documentId);
    assert.equal(document.status, 'received');
    assert.equal(document.mime, DOCX_MIME);

    const job = store.enqueueJob(received.documentId, 'parse', `parse:${received.documentId}`);
    fixture.clock.value = 2_000;
    const runner = createJobRunner({
      store,
      now: () => fixture.clock.value,
      leaseMs: 5_000,
      handlers: {
        parse: createParseHandler({ store }),
        enrich: createEnrichHandler({
          store,
          enricher: async () => {
            enricherCalls += 1;
            throw new Error('enricher must not be called by the DOCX parse path');
          },
        }),
      },
    });
    const outcome = await runner.runOnce();

    assert.equal(outcome.status, 'committed');
    assert.equal(outcome.documentId, received.documentId);
    assert.equal(outcome.blockCount, 6);
    assert.ok(outcome.chunkCount >= 1);
    assert.equal(store.getJob(job.id).status, 'succeeded');
    assert.equal(store.getDocument(received.documentId).status, 'committed');
    assert.equal(store.getDocument(received.documentId).parser_profile, 'synthetic-docx@2');

    const hits = store.search('概述', { ownerScope: 'lab' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].document_id, received.documentId);
    assert.match(hits[0].text, /第一章 & 概述/);
    assert.equal(hits[0].locator.blocks.length, 6);
    assert.deepEqual(hits[0].locator.blocks[1], { part: PART, paragraph: 2 });

    assert.equal(enricherCalls, 0);
    assert.deepEqual(store.listJobs({ stage: 'enrich' }), []);
    assert.equal(store.listChunks(received.documentId).every(
      (chunk) => chunk.enrichment_status === 'pending',
    ), true);

    const artifact = JSON.parse(readFileSync(
      join(root, 'objects', 'artifacts', received.documentId, 'normalized-v1.json'),
      'utf8',
    ));
    assert.equal(artifact.parserName, 'synthetic-docx');
    assert.deepEqual(artifact.blocks.map((block) => block.locator), [
      { part: PART, paragraph: 1 },
      { part: PART, paragraph: 2 },
      { part: PART, paragraph: 3 },
      { part: PART, table: 1, row: 1, cells: [1, 2] },
      { part: PART, table: 1, row: 2, cells: [1, 2] },
      { part: PART, paragraph: 4 },
    ]);
  } finally {
    dispose(fixture);
  }
});

test('DOCX parse failures leave the document received and expose no XML content', async () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    const fake = createFakeZip('<w:document><w:p><w:t>SECRET_MALFORMED_CONTENT');
    store.registerParser(createDocxTextParser({ zip: fake.zip }));

    const received = store.receiveBytes({
      bytes: ZIP_BYTES,
      originalName: 'broken.docx',
      ownerScope: 'lab',
    });
    const { outcome } = await runParser(fixture, received.documentId);

    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.error_code, 'PARSER_FAILED');
    assert.equal(outcome.error_json.includes('SECRET_MALFORMED_CONTENT'), false);
    assert.equal(store.getDocument(received.documentId).status, 'received');
    assert.deepEqual(store.listChunks(received.documentId), []);
    assert.deepEqual(store.search('SECRET_MALFORMED_CONTENT'), []);
  } finally {
    dispose(fixture);
  }
});

test('missing word/document.xml fails the parse job without committing anything', async () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    const fake = createFakeZip(null, { missing: true });
    store.registerParser(createDocxTextParser({ zip: fake.zip }));

    const received = store.receiveBytes({
      bytes: ZIP_BYTES,
      originalName: 'missing-part.docx',
      ownerScope: 'lab',
    });
    const { outcome } = await runParser(fixture, received.documentId);

    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.error_code, 'PARSER_FAILED');
    assert.equal(store.getDocument(received.documentId).status, 'received');
    assert.equal(store.getDocument(received.documentId).parser_profile, null);
    assert.deepEqual(store.listChunks(received.documentId), []);
    assert.deepEqual(store.search('synthetic'), []);
    assert.deepEqual(fake.calls.file, [PART]);
  } finally {
    dispose(fixture);
  }
});

test('OOXML MIME detection is extension-scoped while ordinary ZIP and macros stay rejected', () => {
  assert.equal(detectMime(ZIP_BYTES, 'synthetic.docx'), DOCX_MIME);
  assert.equal(detectMime(ZIP_BYTES, 'SENSITIVE.DOCX'), DOCX_MIME);
  assert.equal(detectMime(ZIP_BYTES, 'synthetic.pptx'), PPTX_MIME);
  assert.equal(detectMime(ZIP_BYTES, 'synthetic.xlsx'), XLSX_MIME);
  assert.equal(detectMime(ZIP_BYTES, 'synthetic.zip'), 'application/zip');
  assert.equal(detectMime(ZIP_BYTES, 'renamed.txt'), 'application/zip');

  const fixture = createFixture();
  const { store } = fixture;
  try {
    assert.deepEqual(
      store.receiveBytes({ bytes: ZIP_BYTES, originalName: 'ordinary.zip' }),
      { status: 'rejected', reason: 'ARCHIVE_OR_OLE_REQUIRES_SANDBOX', documentId: null },
    );
    assert.deepEqual(
      store.receiveBytes({ bytes: ZIP_BYTES, originalName: 'renamed.txt' }),
      { status: 'rejected', reason: 'ARCHIVE_OR_OLE_REQUIRES_SANDBOX', documentId: null },
    );
    assert.deepEqual(
      store.receiveBytes({ bytes: ZIP_BYTES, originalName: 'macro.docm' }),
      { status: 'rejected', reason: 'ACTIVE_CONTENT_UNSUPPORTED', documentId: null },
    );
    assert.deepEqual(
      store.receiveBytes({ bytes: ZIP_BYTES, originalName: 'macro.xlsm' }),
      { status: 'rejected', reason: 'ACTIVE_CONTENT_UNSUPPORTED', documentId: null },
    );
  } finally {
    dispose(fixture);
  }
});

test('DOCX maxPartBytes rejects an oversized decompressed part without leaking XML', async () => {
  assert.throws(
    () => createDocxTextParser({ zip: createFakeZip().zip, maxPartBytes: 0 }),
    /maxPartBytes must be a positive integer/,
  );
  assert.throws(
    () => createDocxTextParser({ zip: createFakeZip().zip, maxPartBytes: 1.5 }),
    /maxPartBytes must be a positive integer/,
  );

  const secret = 'SECRET_DOCX_XML_MUST_NOT_LEAK';
  const oversizedXml = `<w:document><w:p><w:t>${secret}</w:t></w:p></w:document>`;
  const fake = createFakeZip(oversizedXml);
  const parser = createDocxTextParser({ zip: fake.zip, maxPartBytes: 32 });

  await assert.rejects(
    () => parser.parse({ bytes: ZIP_BYTES }),
    (error) => {
      assert.equal(error.code, 'DOCX_PART_TOO_LARGE');
      assert.match(error.message, /word\/document\.xml.*maxPartBytes/);
      assert.equal(error.message.includes(secret), false);
      assert.equal(String(error.stack).includes(secret), false);
      return true;
    },
  );
  assert.deepEqual(fake.calls.file, [PART]);
  assert.deepEqual(fake.calls.async, ['string']);

  // The guard uses UTF-8 bytes, not JavaScript string length. This synthetic
  // part is 26 characters but 34 UTF-8 bytes.
  const multibyte = createFakeZip('<w:d><w:t>合成合成</w:t></w:d>');
  const multibyteParser = createDocxTextParser({ zip: multibyte.zip, maxPartBytes: 27 });
  await assert.rejects(
    () => multibyteParser.parse({ bytes: ZIP_BYTES }),
    (error) => {
      assert.equal(error.code, 'DOCX_PART_TOO_LARGE');
      return true;
    },
  );
});

test('DOCX default part limit keeps the existing small-document behavior', async () => {
  const fake = createFakeZip();
  const parser = createDocxTextParser({ zip: fake.zip });

  const result = await parser.parse({ bytes: ZIP_BYTES });
  assert.equal(result.blocks.length, 6);
  assert.equal(result.diagnostics.part, PART);
  assert.equal(result.diagnostics.textFound, true);
});
