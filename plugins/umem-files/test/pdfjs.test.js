import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileStore,
  createJobRunner,
  createParseHandler,
  createPdfJsTextParser,
  PDFJS_DEFAULT_LIMITS,
} from '../src/index.js';

const SYNTHETIC_PDF_BYTES = Buffer.from(
  '%PDF-1.4\n% synthetic offline PDF.js test document\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n',
  'ascii',
);

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'umem-files-pdfjs-test-'));
}

function createFakePdfJs(pages, options = {}) {
  const calls = {
    getDocument: [],
    pageNumbers: [],
    getTextContent: 0,
    pageCleanup: 0,
    documentCleanup: 0,
    documentDestroy: 0,
    taskDestroy: 0,
  };
  const failure = options.failure ?? new Error('synthetic PDF.js failure');
  const pdfDocument = {
    numPages: pages.length,
    async getPage(pageNumber) {
      calls.pageNumbers.push(pageNumber);
      return {
        async getTextContent() {
          calls.getTextContent += 1;
          if (options.textContentFailure) throw failure;
          return { items: pages[pageNumber - 1] ?? [] };
        },
        async cleanup() {
          calls.pageCleanup += 1;
        },
      };
    },
    async cleanup() {
      calls.documentCleanup += 1;
      if (options.cleanupFailure) throw failure;
    },
    async destroy() {
      calls.documentDestroy += 1;
      if (options.destroyFailure) throw failure;
    },
  };
  const loadingTask = {
    promise: options.loadingFailure ? Promise.reject(failure) : Promise.resolve(pdfDocument),
    async destroy() {
      calls.taskDestroy += 1;
      if (options.taskDestroyFailure) throw failure;
    },
  };
  const pdfjs = {
    getDocument(input) {
      calls.getDocument.push(input);
      if (options.getDocumentFailure) throw failure;
      return loadingTask;
    },
  };
  return { pdfjs, calls, pdfDocument, loadingTask };
}

test('PDF.js adapter validates injection and preserves page locators, hasEOL, and diagnostics', async () => {
  assert.throws(() => createPdfJsTextParser(), /PDF\.js module with getDocument/);
  assert.throws(() => createPdfJsTextParser({ pdfjs: {} }), /getDocument/);

  const fake = createFakePdfJs([
    [
      { str: 'Synthetic first ', hasEOL: false },
      { str: 'line', hasEOL: true },
      { str: 'Second line', hasEOL: true },
    ],
    [
      { str: '合成第二页。', hasEOL: true },
    ],
    [],
  ]);
  const parser = createPdfJsTextParser({
    pdfjs: fake.pdfjs,
    name: 'synthetic-pdfjs',
    version: '2',
  });

  assert.equal(parser.name, 'synthetic-pdfjs');
  assert.equal(parser.version, '2');
  assert.equal(parser.mime, 'application/pdf');
  assert.deepEqual(parser.extensions, ['.pdf']);

  const parsed = await parser.parse({
    bytes: SYNTHETIC_PDF_BYTES,
    fileName: 'synthetic.pdf',
    mime: 'application/pdf',
    documentId: 'synthetic-document',
  });

  assert.equal(parsed.parserName, 'synthetic-pdfjs');
  assert.equal(parsed.parserVersion, '2');
  assert.equal(parsed.pageCount, 3);
  assert.equal(parsed.textFound, true);
  assert.deepEqual(parsed.blocks.map((block) => ({
    ordinal: block.ordinal,
    blockType: block.blockType,
    text: block.text,
    locator: block.locator,
  })), [
    {
      ordinal: 0,
      blockType: 'text',
      text: 'Synthetic first line\nSecond line\n',
      locator: { fileName: 'synthetic.pdf', page: 1 },
    },
    {
      ordinal: 1,
      blockType: 'text',
      text: '合成第二页。\n',
      locator: { fileName: 'synthetic.pdf', page: 2 },
    },
    {
      ordinal: 2,
      blockType: 'text',
      text: '',
      locator: { fileName: 'synthetic.pdf', page: 3 },
    },
  ]);
  assert.deepEqual(parsed.diagnostics, {
    format: 'pdf',
    pageCount: 3,
    textFound: true,
    adapter: 'synthetic-pdfjs',
    blockMode: 'page',
    blockCount: 3,
    emptyPageCount: 1,
  });

  assert.equal(fake.calls.getDocument.length, 1);
  const [input] = fake.calls.getDocument;
  assert.equal(input.data instanceof Uint8Array, true);
  assert.notEqual(input.data.buffer, SYNTHETIC_PDF_BYTES.buffer);
  assert.deepEqual([...input.data], [...SYNTHETIC_PDF_BYTES]);
  assert.equal(input.disableWorker, true);
  assert.equal(input.useWorkerFetch, false);
  assert.equal(input.isEvalSupported, false);
  assert.deepEqual(fake.calls.pageNumbers, [1, 2, 3]);
  assert.equal(fake.calls.getTextContent, 3);
  assert.equal(fake.calls.documentCleanup, 1);
  assert.equal(fake.calls.documentDestroy, 1);
  assert.equal(fake.calls.taskDestroy, 1);
});

test('PDF.js explicit page mode matches the default page behavior', async () => {
  const pages = [[
    { str: 'Default ', hasEOL: false },
    { str: 'page block', hasEOL: true },
    { str: 'still one block', hasEOL: true },
  ], []];
  const defaultFake = createFakePdfJs(pages);
  const explicitFake = createFakePdfJs(pages);
  const defaultParser = createPdfJsTextParser({ pdfjs: defaultFake.pdfjs });
  const explicitParser = createPdfJsTextParser({ pdfjs: explicitFake.pdfjs, blockMode: 'page' });

  const parsedDefault = await defaultParser.parse({
    bytes: SYNTHETIC_PDF_BYTES,
    fileName: 'synthetic.pdf',
  });
  const parsedExplicit = await explicitParser.parse({
    bytes: SYNTHETIC_PDF_BYTES,
    fileName: 'synthetic.pdf',
  });

  assert.deepEqual(parsedExplicit.blocks, parsedDefault.blocks);
  assert.deepEqual(parsedExplicit.diagnostics, parsedDefault.diagnostics);
  assert.equal(parsedExplicit.diagnostics.blockMode, 'page');
  assert.equal(parsedExplicit.diagnostics.blockCount, 2);
  assert.equal(parsedExplicit.diagnostics.emptyPageCount, 1);
  assert.deepEqual(parsedExplicit.blocks.map((block) => block.locator), [
    { fileName: 'synthetic.pdf', page: 1 },
    { fileName: 'synthetic.pdf', page: 2 },
  ]);
});

test('PDF.js paragraph mode splits at blank lines and line boundaries with stable locators', async () => {
  const fake = createFakePdfJs([
    [
      { str: 'Alpha ', hasEOL: false },
      { str: 'line one', hasEOL: true },
      { str: 'Alpha line two', hasEOL: true },
      { str: '   ', hasEOL: true },
      { str: '中文', hasEOL: false },
      { str: '段落', hasEOL: false },
      { str: 'PDF', hasEOL: true },
    ],
    [
      { str: 'No blank one', hasEOL: true },
      { str: 'No blank two', hasEOL: true },
      { str: 'No blank three', hasEOL: true },
    ],
    [],
  ]);
  const parser = createPdfJsTextParser({ pdfjs: fake.pdfjs, blockMode: 'paragraph' });

  const parsed = await parser.parse({
    bytes: SYNTHETIC_PDF_BYTES,
    fileName: 'synthetic.pdf',
    mime: 'application/pdf',
    documentId: 'synthetic-paragraph-document',
  });

  assert.equal(parsed.pageCount, 3);
  assert.equal(parsed.textFound, true);
  assert.deepEqual(parsed.blocks.map((block) => ({
    ordinal: block.ordinal,
    blockType: block.blockType,
    text: block.text,
    locator: block.locator,
  })), [
    {
      ordinal: 0,
      blockType: 'text',
      text: 'Alpha line one\nAlpha line two',
      locator: {
        fileName: 'synthetic.pdf',
        page: 1,
        paragraph: 1,
        lineStart: 1,
        lineEnd: 2,
      },
    },
    {
      ordinal: 1,
      blockType: 'text',
      text: '中文段落PDF',
      locator: {
        fileName: 'synthetic.pdf',
        page: 1,
        paragraph: 2,
        lineStart: 4,
        lineEnd: 4,
      },
    },
    {
      ordinal: 2,
      blockType: 'text',
      text: 'No blank one',
      locator: {
        fileName: 'synthetic.pdf',
        page: 2,
        paragraph: 1,
        lineStart: 1,
        lineEnd: 1,
      },
    },
    {
      ordinal: 3,
      blockType: 'text',
      text: 'No blank two',
      locator: {
        fileName: 'synthetic.pdf',
        page: 2,
        paragraph: 2,
        lineStart: 2,
        lineEnd: 2,
      },
    },
    {
      ordinal: 4,
      blockType: 'text',
      text: 'No blank three',
      locator: {
        fileName: 'synthetic.pdf',
        page: 2,
        paragraph: 3,
        lineStart: 3,
        lineEnd: 3,
      },
    },
  ]);
  assert.equal(parsed.blocks.every((block) => block.metadata && Object.keys(block.metadata).length === 0), true);
  assert.deepEqual(parsed.diagnostics, {
    format: 'pdf',
    pageCount: 3,
    textFound: true,
    adapter: 'pdfjs-text',
    blockMode: 'paragraph',
    blockCount: 5,
    emptyPageCount: 1,
  });
  assert.equal(
    JSON.stringify(parsed.diagnostics).includes('Alpha line one'),
    false,
    'diagnostics must not contain extracted text',
  );
});

test('PDF.js paragraph mode counts literal newlines and blank EOL items as one boundary', async () => {
  const fake = createFakePdfJs([[
    { str: 'First\nSecond', hasEOL: true },
    { str: '\n', hasEOL: true },
    { str: 'Third', hasEOL: true },
  ]]);
  const parser = createPdfJsTextParser({ pdfjs: fake.pdfjs, blockMode: 'paragraph' });

  const parsed = await parser.parse({ bytes: SYNTHETIC_PDF_BYTES, fileName: 'synthetic.pdf' });

  assert.deepEqual(parsed.blocks.map((block) => ({
    text: block.text,
    locator: block.locator,
  })), [
    {
      text: 'First\nSecond',
      locator: {
        fileName: 'synthetic.pdf',
        page: 1,
        paragraph: 1,
        lineStart: 1,
        lineEnd: 2,
      },
    },
    {
      text: 'Third',
      locator: {
        fileName: 'synthetic.pdf',
        page: 1,
        paragraph: 2,
        lineStart: 4,
        lineEnd: 4,
      },
    },
  ]);
  assert.equal(parsed.diagnostics.blockCount, 2);
  assert.equal(parsed.diagnostics.emptyPageCount, 0);
});

test('PDF.js paragraph mode still cleans up when extraction fails', async () => {
  const failure = new Error('synthetic paragraph extraction failure');
  const fake = createFakePdfJs([[{ str: 'unused', hasEOL: true }]], {
    textContentFailure: failure,
    failure,
  });
  const parser = createPdfJsTextParser({ pdfjs: fake.pdfjs, blockMode: 'paragraph' });

  await assert.rejects(
    () => parser.parse({ bytes: SYNTHETIC_PDF_BYTES, fileName: 'synthetic.pdf' }),
    /synthetic paragraph extraction failure/,
  );
  assert.equal(fake.calls.getDocument.length, 1);
  assert.equal(fake.calls.documentCleanup, 1);
  assert.equal(fake.calls.documentDestroy, 1);
  assert.equal(fake.calls.taskDestroy, 1);
});

test('PDF.js adapter rejects unknown block modes before loading a document', () => {
  const fake = createFakePdfJs([]);
  for (const blockMode of ['line', 'PAGE', '', null, true]) {
    assert.throws(
      () => createPdfJsTextParser({ pdfjs: fake.pdfjs, blockMode }),
      /blockMode must be 'page' or 'paragraph'/,
    );
  }
  assert.equal(fake.calls.getDocument.length, 0);
});

test('PDF.js adapter forwards only explicit safe local document options', async () => {
  const fake = createFakePdfJs([[{ str: 'Hello', hasEOL: true }]]);
  const parser = createPdfJsTextParser({
    pdfjs: fake.pdfjs,
    documentOptions: {
      standardFontDataUrl: './fixtures/pdfjs/standard_fonts/',
      cMapUrl: '../fixtures/pdfjs/cmaps/',
      cMapPacked: true,
      useSystemFonts: false,
      disableFontFace: true,
      url: 'https://example.invalid/synthetic.pdf',
      remote: 'https://example.invalid/resources/',
      data: Buffer.from('caller override must not win'),
      disableWorker: false,
    },
  });

  const parsed = await parser.parse({
    bytes: SYNTHETIC_PDF_BYTES,
    fileName: 'synthetic.pdf',
  });
  assert.equal(parsed.textFound, true);

  const [input] = fake.calls.getDocument;
  assert.equal(input.standardFontDataUrl, './fixtures/pdfjs/standard_fonts/');
  assert.equal(input.cMapUrl, '../fixtures/pdfjs/cmaps/');
  assert.equal(input.cMapPacked, true);
  assert.equal(input.useSystemFonts, false);
  assert.equal(input.disableFontFace, true);
  assert.equal(Object.hasOwn(input, 'url'), false);
  assert.equal(Object.hasOwn(input, 'remote'), false);
  assert.equal(input.disableWorker, true);
  assert.equal(input.useWorkerFetch, false);
  assert.equal(input.isEvalSupported, false);
  assert.equal(input.data instanceof Uint8Array, true);
  assert.deepEqual([...input.data], [...SYNTHETIC_PDF_BYTES]);
});

test('PDF.js adapter adds no font, CMap, or remote options by default', async () => {
  const fake = createFakePdfJs([[{ str: 'Hello', hasEOL: true }]]);
  const parser = createPdfJsTextParser({ pdfjs: fake.pdfjs });

  await parser.parse({ bytes: SYNTHETIC_PDF_BYTES, fileName: 'synthetic.pdf' });

  const [input] = fake.calls.getDocument;
  for (const key of [
    'standardFontDataUrl',
    'cMapUrl',
    'cMapPacked',
    'useSystemFonts',
    'disableFontFace',
    'url',
    'remote',
  ]) {
    assert.equal(Object.hasOwn(input, key), false, `${key} must not be added implicitly`);
  }
});

test('PDF.js adapter rejects malformed or remote document options', () => {
  const fake = createFakePdfJs([]);
  assert.throws(
    () => createPdfJsTextParser({ pdfjs: fake.pdfjs, documentOptions: [] }),
    /documentOptions must be a plain object/,
  );
  assert.throws(
    () => createPdfJsTextParser({
      pdfjs: fake.pdfjs,
      documentOptions: { cMapUrl: 'https://example.invalid/cmaps/' },
    }),
    /must be a local path/,
  );
  assert.throws(
    () => createPdfJsTextParser({
      pdfjs: fake.pdfjs,
      documentOptions: { standardFontDataUrl: '//example.invalid/fonts/' },
    }),
    /must be a local path/,
  );
  assert.throws(
    () => createPdfJsTextParser({
      pdfjs: fake.pdfjs,
      documentOptions: { cMapUrl: '\\\\example.invalid\\cmaps\\' },
    }),
    /must be a local path/,
  );
  assert.throws(
    () => createPdfJsTextParser({
      pdfjs: fake.pdfjs,
      documentOptions: { standardFontDataUrl: 'file://example.invalid/fonts/' },
    }),
    /must be a local path/,
  );
  assert.throws(
    () => createPdfJsTextParser({
      pdfjs: fake.pdfjs,
      documentOptions: { cMapPacked: 'true' },
    }),
    /must be a boolean/,
  );
  assert.equal(fake.calls.getDocument.length, 0);
});

test('PDF.js adapter joins adjacent ASCII word fragments without source whitespace', async () => {
  const fake = createFakePdfJs([[
    { str: 'Hello', hasEOL: false },
    { str: 'World', hasEOL: true },
    { str: 'PDF', hasEOL: false },
    { str: '123', hasEOL: true },
    { str: 'already ', hasEOL: false },
    { str: 'spaced', hasEOL: true },
  ]]);
  const parser = createPdfJsTextParser({ pdfjs: fake.pdfjs });

  const parsed = await parser.parse({ bytes: SYNTHETIC_PDF_BYTES, fileName: 'synthetic.pdf' });

  assert.equal(parsed.blocks[0].text, 'Hello World\nPDF 123\nalready spaced\n');
});

test('PDF.js adapter does not force spaces between Chinese or punctuation fragments', async () => {
  const fake = createFakePdfJs([[
    { str: '中文', hasEOL: false },
    { str: '记忆', hasEOL: false },
    { str: '。', hasEOL: false },
    { str: '第二页', hasEOL: false },
    { str: 'PDF', hasEOL: true },
  ]]);
  const parser = createPdfJsTextParser({ pdfjs: fake.pdfjs });

  const parsed = await parser.parse({ bytes: SYNTHETIC_PDF_BYTES, fileName: 'synthetic.pdf' });

  assert.equal(parsed.blocks[0].text, '中文记忆。第二页PDF\n');
});

test('PDF.js adapter fails closed on invalid bytes and loading errors, and still cleans up', async () => {
  const fake = createFakePdfJs([[{ str: 'unused', hasEOL: true }]]);
  const parser = createPdfJsTextParser({ pdfjs: fake.pdfjs });

  await assert.rejects(
    () => parser.parse({ bytes: 'not bytes', fileName: 'synthetic.pdf' }),
    /Buffer or Uint8Array/,
  );
  assert.equal(fake.calls.getDocument.length, 0);

  const loading = createFakePdfJs([], {
    loadingFailure: new Error('synthetic loading task rejection'),
    failure: new Error('synthetic loading task rejection'),
  });
  const loadingParser = createPdfJsTextParser({ pdfjs: loading.pdfjs });
  await assert.rejects(
    () => loadingParser.parse({ bytes: SYNTHETIC_PDF_BYTES, fileName: 'synthetic.pdf' }),
    /synthetic loading task rejection/,
  );
  assert.equal(loading.calls.taskDestroy, 1);
  assert.equal(loading.calls.documentCleanup, 0);

  const failingPage = createFakePdfJs([[{ str: 'unused', hasEOL: true }]], {
    textContentFailure: new Error('synthetic text extraction failure'),
    failure: new Error('synthetic text extraction failure'),
  });
  const failingParser = createPdfJsTextParser({ pdfjs: failingPage.pdfjs });
  await assert.rejects(
    () => failingParser.parse({ bytes: SYNTHETIC_PDF_BYTES, fileName: 'synthetic.pdf' }),
    /synthetic text extraction failure/,
  );
  assert.equal(failingPage.calls.documentCleanup, 1);
  assert.equal(failingPage.calls.documentDestroy, 1);
  assert.equal(failingPage.calls.taskDestroy, 1);

  const cleanupFailure = createFakePdfJs([[{ str: 'still parsed', hasEOL: true }]], {
    cleanupFailure: new Error('synthetic cleanup failure'),
    destroyFailure: new Error('synthetic destroy failure'),
    taskDestroyFailure: new Error('synthetic task destroy failure'),
  });
  const resilientParser = createPdfJsTextParser({ pdfjs: cleanupFailure.pdfjs });
  const parsed = await resilientParser.parse({
    bytes: SYNTHETIC_PDF_BYTES,
    fileName: 'synthetic.pdf',
  });
  assert.equal(parsed.textFound, true);
  assert.equal(cleanupFailure.calls.documentCleanup, 1);
  assert.equal(cleanupFailure.calls.documentDestroy, 1);
  assert.equal(cleanupFailure.calls.taskDestroy, 1);
});

test('async parse job commits PDF.js text and makes it searchable through FTS', async () => {
  const root = tempRoot();
  const clock = { value: 1_000 };
  const store = new FileStore({
    dbPath: join(root, 'files.db'),
    storageRoot: join(root, 'objects'),
    now: () => clock.value,
  });
  try {
    const fake = createFakePdfJs([
      [
        { str: 'Synthetic PDF.js phrase 合成检索词', hasEOL: true },
        { str: 'second synthetic line', hasEOL: true },
      ],
      [
        { str: 'Second page 合成第二页', hasEOL: true },
      ],
    ]);
    store.registerParser(createPdfJsTextParser({
      pdfjs: fake.pdfjs,
      name: 'synthetic-pdfjs',
      version: '3',
    }));

    const received = store.receiveBytes({
      bytes: SYNTHETIC_PDF_BYTES,
      originalName: 'synthetic.pdf',
      ownerScope: 'lab',
    });
    assert.equal(received.status, 'received');

    clock.value = 2_000;
    const job = store.enqueueJob(received.documentId, 'parse', 'pdfjs-parse');
    const handler = createParseHandler({ store });
    assert.equal(handler.constructor.name, 'AsyncFunction');

    const runner = createJobRunner({
      store,
      now: () => clock.value,
      leaseMs: 5_000,
      handlers: { parse: handler },
    });
    const pending = runner.runOnce();
    assert.equal(typeof pending.then, 'function');
    const outcome = await pending;

    assert.equal(outcome.documentId, received.documentId);
    assert.equal(outcome.status, 'committed');
    assert.equal(outcome.blockCount, 2);
    assert.ok(outcome.chunkCount >= 1);
    assert.equal(store.getDocument(received.documentId).parser_profile, 'synthetic-pdfjs@3');
    assert.equal(store.getJob(job.id).status, 'succeeded');

    const hits = store.search('合成检索词', { ownerScope: 'lab' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].document_id, received.documentId);
    assert.deepEqual(hits[0].locator.blocks, [
      { fileName: 'synthetic.pdf', page: 1 },
      { fileName: 'synthetic.pdf', page: 2 },
    ]);

    const artifact = JSON.parse(readFileSync(
      join(root, 'objects', 'artifacts', received.documentId, 'normalized-v1.json'),
      'utf8',
    ));
    assert.equal(artifact.parserName, 'synthetic-pdfjs');
    assert.deepEqual(artifact.blocks.map((block) => block.locator), [
      { fileName: 'synthetic.pdf', page: 1 },
      { fileName: 'synthetic.pdf', page: 2 },
    ]);
    assert.equal(artifact.diagnostics.format, 'pdf');
    assert.equal(artifact.diagnostics.textFound, true);
    assert.equal(artifact.diagnostics.pageCount, 2);

    assert.equal(runner.runOnce(), null);
    assert.equal(fake.calls.documentCleanup, 1);
    assert.equal(fake.calls.documentDestroy, 1);
    assert.equal(fake.calls.taskDestroy, 1);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('paragraph-mode parse job commits fine-grained blocks and makes them searchable through FTS', async () => {
  const root = tempRoot();
  const clock = { value: 1_000 };
  const store = new FileStore({
    dbPath: join(root, 'files.db'),
    storageRoot: join(root, 'objects'),
    now: () => clock.value,
  });
  try {
    const fake = createFakePdfJs([
      [
        { str: 'Synthetic PDF.js phrase 合成检索词', hasEOL: true },
        { str: '', hasEOL: true },
        { str: 'Second synthetic paragraph', hasEOL: true },
      ],
      [],
    ]);
    store.registerParser(createPdfJsTextParser({
      pdfjs: fake.pdfjs,
      name: 'synthetic-pdfjs',
      version: '4',
      blockMode: 'paragraph',
    }));

    const received = store.receiveBytes({
      bytes: SYNTHETIC_PDF_BYTES,
      originalName: 'synthetic.pdf',
      ownerScope: 'lab',
    });
    assert.equal(received.status, 'received');

    clock.value = 2_000;
    const job = store.enqueueJob(received.documentId, 'parse', 'pdfjs-paragraph-parse');
    const runner = createJobRunner({
      store,
      now: () => clock.value,
      leaseMs: 5_000,
      handlers: { parse: createParseHandler({ store }) },
    });
    const outcome = await runner.runOnce();

    assert.equal(outcome.documentId, received.documentId);
    assert.equal(outcome.status, 'committed');
    assert.equal(outcome.blockCount, 2);
    assert.ok(outcome.chunkCount >= 1);
    assert.equal(store.getDocument(received.documentId).parser_profile, 'synthetic-pdfjs@4');
    assert.equal(store.getJob(job.id).status, 'succeeded');

    const hits = store.search('合成检索词', { ownerScope: 'lab' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].document_id, received.documentId);
    assert.deepEqual(hits[0].locator.blocks, [
      {
        fileName: 'synthetic.pdf',
        page: 1,
        paragraph: 1,
        lineStart: 1,
        lineEnd: 1,
      },
      {
        fileName: 'synthetic.pdf',
        page: 1,
        paragraph: 2,
        lineStart: 3,
        lineEnd: 3,
      },
    ]);

    const artifact = JSON.parse(readFileSync(
      join(root, 'objects', 'artifacts', received.documentId, 'normalized-v1.json'),
      'utf8',
    ));
    assert.equal(artifact.parserName, 'synthetic-pdfjs');
    assert.deepEqual(artifact.blocks.map((block) => block.locator), [
      {
        fileName: 'synthetic.pdf',
        page: 1,
        paragraph: 1,
        lineStart: 1,
        lineEnd: 1,
      },
      {
        fileName: 'synthetic.pdf',
        page: 1,
        paragraph: 2,
        lineStart: 3,
        lineEnd: 3,
      },
    ]);
    assert.equal(artifact.diagnostics.format, 'pdf');
    assert.equal(artifact.diagnostics.textFound, true);
    assert.equal(artifact.diagnostics.pageCount, 2);
    assert.equal(artifact.diagnostics.blockMode, 'paragraph');
    assert.equal(artifact.diagnostics.blockCount, 2);
    assert.equal(artifact.diagnostics.emptyPageCount, 1);
    assert.equal(
      JSON.stringify(artifact.diagnostics).includes('Synthetic PDF.js phrase'),
      false,
      'persisted diagnostics must not contain extracted text',
    );

    assert.equal(runner.runOnce(), null);
    assert.equal(fake.calls.documentCleanup, 1);
    assert.equal(fake.calls.documentDestroy, 1);
    assert.equal(fake.calls.taskDestroy, 1);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PDF.js failures fail the parse job safely without persisting raw content', async () => {
  const root = tempRoot();
  const clock = { value: 1_000 };
  const store = new FileStore({
    dbPath: join(root, 'files.db'),
    storageRoot: join(root, 'objects'),
    now: () => clock.value,
  });
  try {
    const rawMarker = 'SYNTHETIC RAW PDF CONTENT MUST NOT REACH JOB DETAIL';
    const fake = createFakePdfJs([], {
      loadingFailure: new Error(rawMarker),
    });
    store.registerParser(createPdfJsTextParser({
      pdfjs: fake.pdfjs,
      name: 'synthetic-pdfjs',
      version: '1',
    }));

    const received = store.receiveBytes({
      bytes: SYNTHETIC_PDF_BYTES,
      originalName: 'synthetic.pdf',
    });
    clock.value = 2_000;
    const job = store.enqueueJob(received.documentId, 'parse', 'pdfjs-failure');
    const runner = createJobRunner({
      store,
      now: () => clock.value,
      leaseMs: 5_000,
      handlers: { parse: createParseHandler({ store }) },
    });

    const outcome = await runner.runOnce();
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.error_code, 'PARSER_FAILED');
    assert.deepEqual(JSON.parse(outcome.error_json), {
      documentId: received.documentId,
      mime: 'application/pdf',
      parserName: 'synthetic-pdfjs',
    });
    assert.equal(outcome.error_json.includes(rawMarker), false);
    assert.equal(store.getDocument(received.documentId).status, 'received');
    assert.equal(store.getJob(job.id).status, 'failed');
    assert.deepEqual(store.search('synthetic'), []);
    assert.equal(fake.calls.taskDestroy, 1);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('sync parsers still complete through the async parse handler', async () => {
  const root = tempRoot();
  const clock = { value: 1_000 };
  const store = new FileStore({
    dbPath: join(root, 'files.db'),
    storageRoot: join(root, 'objects'),
    now: () => clock.value,
  });
  try {
    store.registerParser({
      name: 'synthetic-sync',
      version: '1',
      mime: 'application/x-umem-sync',
      extensions: ['.sync'],
      parse: () => ({
        blocks: [{ ordinal: 0, blockType: 'text', text: 'synthetic sync parser text' }],
        diagnostics: { extractor: 'sync' },
      }),
    });
    const received = store.receiveBytes({
      bytes: Buffer.from('synthetic sync parser bytes', 'utf8'),
      originalName: 'synthetic.sync',
    });
    clock.value = 2_000;
    store.enqueueJob(received.documentId, 'parse', 'sync-parse');
    const runner = createJobRunner({
      store,
      now: () => clock.value,
      leaseMs: 5_000,
      handlers: { parse: createParseHandler({ store }) },
    });

    const outcome = await runner.runOnce();
    assert.equal(outcome.status, 'committed');
    assert.equal(outcome.blockCount, 1);
    assert.equal(store.getDocument(received.documentId).parser_profile, 'synthetic-sync@1');
    assert.equal(store.search('sync parser').length, 1);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PDF.js limits have bounded defaults and reject invalid overrides', () => {
  assert.deepEqual(PDFJS_DEFAULT_LIMITS, {
    maxPages: 2_000,
    maxPageTextChars: 1_000_000,
    maxTextChars: 20_000_000,
    maxBlocks: 200_000,
  });
  const fake = createFakePdfJs([]);
  for (const [name, value] of [
    ['maxPages', 0],
    ['maxPages', -1],
    ['maxPages', 1.5],
    ['maxPages', '10'],
    ['maxPages', null],
    ['maxPageTextChars', 0],
    ['maxTextChars', -5],
    ['maxBlocks', Infinity],
  ]) {
    assert.throws(
      () => createPdfJsTextParser({ pdfjs: fake.pdfjs, [name]: value }),
      new RegExp(`${name} must be a positive integer`),
    );
  }
  assert.equal(fake.calls.getDocument.length, 0);
});

test('PDF.js page-count limit rejects before extracting pages and still cleans up', async () => {
  const fake = createFakePdfJs([
    [{ str: 'page one' }],
    [{ str: 'page two' }],
    [{ str: 'page three' }],
  ]);
  const parser = createPdfJsTextParser({ pdfjs: fake.pdfjs, maxPages: 2 });

  await assert.rejects(
    () => parser.parse({ bytes: SYNTHETIC_PDF_BYTES, fileName: 'synthetic.pdf' }),
    (error) => {
      assert.equal(error.code, 'PDF_PAGE_LIMIT_EXCEEDED');
      assert.match(error.message, /3 pages.*maxPages \(2\)/);
      return true;
    },
  );
  assert.deepEqual(fake.calls.pageNumbers, []);
  assert.equal(fake.calls.getTextContent, 0);
  assert.equal(fake.calls.documentCleanup, 1);
  assert.equal(fake.calls.documentDestroy, 1);
  assert.equal(fake.calls.taskDestroy, 1);
});

test('PDF.js per-page, cumulative text, and block limits fail without partial blocks', async () => {
  const perPage = createFakePdfJs([
    [{ str: 'SECRET_PAGE_TEXT_ABCDEFGHIJ', hasEOL: false }],
  ]);
  const perPageParser = createPdfJsTextParser({
    pdfjs: perPage.pdfjs,
    maxPageTextChars: 5,
    maxTextChars: 100,
  });
  await assert.rejects(
    () => perPageParser.parse({ bytes: SYNTHETIC_PDF_BYTES, fileName: 'synthetic.pdf' }),
    (error) => {
      assert.equal(error.code, 'PDF_PAGE_TEXT_LIMIT_EXCEEDED');
      assert.equal(error.message.includes('SECRET_PAGE_TEXT'), false);
      assert.equal(error.message.includes('ABCDEFGHIJ'), false);
      return true;
    },
  );
  assert.equal(perPage.calls.getTextContent, 1);
  assert.equal(perPage.calls.documentCleanup, 1);
  assert.equal(perPage.calls.documentDestroy, 1);
  assert.equal(perPage.calls.taskDestroy, 1);

  const cumulative = createFakePdfJs([
    [{ str: 'abc', hasEOL: false }],
    [{ str: 'def', hasEOL: false }],
  ]);
  const cumulativeParser = createPdfJsTextParser({
    pdfjs: cumulative.pdfjs,
    maxPageTextChars: 10,
    maxTextChars: 5,
  });
  await assert.rejects(
    () => cumulativeParser.parse({ bytes: SYNTHETIC_PDF_BYTES, fileName: 'synthetic.pdf' }),
    (error) => {
      assert.equal(error.code, 'PDF_TEXT_LIMIT_EXCEEDED');
      return true;
    },
  );
  assert.equal(cumulative.calls.getTextContent, 2);
  assert.equal(cumulative.calls.documentCleanup, 1);
  assert.equal(cumulative.calls.documentDestroy, 1);
  assert.equal(cumulative.calls.taskDestroy, 1);

  const blockLimited = createFakePdfJs([[
    { str: 'one', hasEOL: true },
    { str: 'two', hasEOL: true },
    { str: 'three', hasEOL: true },
  ]]);
  const blockParser = createPdfJsTextParser({
    pdfjs: blockLimited.pdfjs,
    blockMode: 'paragraph',
    maxBlocks: 2,
  });
  await assert.rejects(
    () => blockParser.parse({ bytes: SYNTHETIC_PDF_BYTES, fileName: 'synthetic.pdf' }),
    (error) => {
      assert.equal(error.code, 'PDF_BLOCK_LIMIT_EXCEEDED');
      return true;
    },
  );
  assert.equal(blockLimited.calls.getTextContent, 1);
  assert.equal(blockLimited.calls.documentCleanup, 1);
  assert.equal(blockLimited.calls.documentDestroy, 1);
  assert.equal(blockLimited.calls.taskDestroy, 1);
});

test('PDF.js limits accept equality at the configured boundary', async () => {
  const fake = createFakePdfJs([[
    { str: 'ab', hasEOL: false },
  ]]);
  const parser = createPdfJsTextParser({
    pdfjs: fake.pdfjs,
    maxPages: 1,
    maxPageTextChars: 2,
    maxTextChars: 2,
    maxBlocks: 1,
  });

  const parsed = await parser.parse({ bytes: SYNTHETIC_PDF_BYTES, fileName: 'synthetic.pdf' });
  assert.equal(parsed.pageCount, 1);
  assert.equal(parsed.blocks.length, 1);
  assert.equal(parsed.blocks[0].text, 'ab');
  assert.equal(fake.calls.documentCleanup, 1);
  assert.equal(fake.calls.documentDestroy, 1);
  assert.equal(fake.calls.taskDestroy, 1);
});
