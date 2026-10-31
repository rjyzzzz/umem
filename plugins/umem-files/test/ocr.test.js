import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileStore,
  OCR_ERROR_CODES,
  createJobRunner,
  createOcrTextParser,
  createParseHandler,
  createTextPdfParser,
  detectMime,
} from '../src/index.js';

// These are opaque placeholders. The tests never create or open a real image,
// never read a real PDF, and never call a real OCR engine.
const SYNTHETIC_IMAGE_BYTES = Buffer.from(
  'synthetic image placeholder; not a real PNG/JPEG/WebP/TIFF payload',
  'utf8',
);
const SYNTHETIC_PDF_BYTES = Buffer.from(
  '%PDF-1.4\n% synthetic offline scan placeholder\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n',
  'ascii',
);

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'umem-files-ocr-test-'));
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

async function runParse(fixture, documentId) {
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

function pageNumbersOcr(resultFactory) {
  return async (input) => resultFactory(input);
}

test('image bytes go directly to the injected OCR function', async () => {
  const calls = [];
  const parser = createOcrTextParser({
    name: 'synthetic-ocr',
    version: '2',
    ocr: async (input) => {
      calls.push(input);
      return {
        text: ' 合成 OCR\r\n第一页  ',
        confidence: 0.91,
        language: 'zh',
        lines: [
          { text: '合成 OCR', confidence: 0.9, bbox: [0, 0, 100, 20] },
        ],
      };
    },
  });

  assert.equal(parser.name, 'synthetic-ocr');
  assert.equal(parser.version, '2');
  assert.deepEqual(parser.mimes, ['image/png', 'image/jpeg', 'image/webp', 'image/tiff']);
  assert.deepEqual(parser.extensions, ['.png', '.jpg', '.jpeg', '.webp', '.tif', '.tiff']);

  const result = await parser.parse({
    bytes: SYNTHETIC_IMAGE_BYTES,
    mime: 'image/png',
    fileName: 'synthetic-scan.png',
    metadata: { fixture: 'synthetic' },
    documentId: 'synthetic-document',
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].bytes, SYNTHETIC_IMAGE_BYTES);
  assert.equal(calls[0].pageNumber, 1);
  assert.equal(calls[0].pageCount, 1);
  assert.equal(calls[0].mime, 'image/png');
  assert.equal(calls[0].documentId, 'synthetic-document');
  assert.deepEqual(calls[0].metadata, { fixture: 'synthetic' });

  assert.equal(result.blocks.length, 1);
  const block = result.blocks[0];
  const expectedText = ' 合成 OCR\n第一页  ';
  assert.equal(block.kind, 'ocr-page');
  assert.equal(block.blockType, 'ocr-page');
  assert.equal(block.text, expectedText);
  assert.deepEqual(block.locator, { page: 1, source: 'ocr' });
  assert.equal(block.language, 'zh');
  assert.equal(block.ocrConfidence, 0.91);
  assert.equal(Object.hasOwn(block, 'metadata'), false);

  assert.deepEqual(result.diagnostics, {
    ocr: true,
    format: 'ocr',
    source: 'image',
    engine: 'synthetic-ocr',
    engineVersion: '2',
    pageCount: 1,
    textFound: true,
    textChars: expectedText.length,
    lineCount: 1,
    blockCount: 0,
    confidenceSummary: { count: 1, min: 0.91, max: 0.91, average: 0.91 },
    needsReview: false,
    adapter: 'synthetic-ocr',
  });
  assert.equal(JSON.stringify(result).includes(SYNTHETIC_IMAGE_BYTES.toString('utf8')), false);
});

test('non-image input is rasterized then OCRed page by page', async () => {
  const rasterCalls = [];
  const ocrCalls = [];
  const pageImages = [Buffer.from('synthetic page image one'), Buffer.from('synthetic page image two')];
  const parser = createOcrTextParser({
    name: 'synthetic-ocr',
    version: '3',
    rasterize: async (input) => {
      rasterCalls.push(input);
      return {
        pages: pageImages.map((bytes, index) => ({
          bytes,
          mime: 'image/png',
          pageNumber: index + 1,
        })),
        pageCount: 2,
      };
    },
    ocr: async (input) => {
      ocrCalls.push(input);
      return {
        pageNumber: input.pageNumber,
        text: input.pageNumber === 1 ? '第一页\r\n文本' : '第二页 文本',
        confidence: input.pageNumber === 1 ? 0.8 : 0.4,
        metadata: { language: 'zh' },
      };
    },
  });

  const result = await parser.parse({
    bytes: SYNTHETIC_PDF_BYTES,
    mime: 'application/pdf',
    fileName: 'synthetic-scan.pdf',
    metadata: { fixture: 'synthetic' },
  });

  assert.equal(rasterCalls.length, 1);
  assert.deepEqual(rasterCalls[0].bytes, SYNTHETIC_PDF_BYTES);
  assert.equal(rasterCalls[0].mime, 'application/pdf');
  assert.equal(rasterCalls[0].maxPages, 50);
  assert.deepEqual(rasterCalls[0].metadata, { fixture: 'synthetic' });

  assert.equal(ocrCalls.length, 2);
  assert.deepEqual(ocrCalls.map((call) => call.pageNumber), [1, 2]);
  assert.deepEqual(ocrCalls.map((call) => call.pageCount), [2, 2]);
  assert.deepEqual(ocrCalls.map((call) => call.mime), ['image/png', 'image/png']);
  assert.deepEqual(ocrCalls.map((call) => call.bytes), pageImages);

  assert.deepEqual(result.blocks.map((block) => ({
    kind: block.kind,
    blockType: block.blockType,
    text: block.text,
    locator: block.locator,
    language: block.language,
    ocrConfidence: block.ocrConfidence,
  })), [
    {
      kind: 'ocr-page',
      blockType: 'ocr-page',
      text: '第一页\n文本',
      locator: { page: 1, source: 'ocr', image: 1 },
      language: 'zh',
      ocrConfidence: 0.8,
    },
    {
      kind: 'ocr-page',
      blockType: 'ocr-page',
      text: '第二页 文本',
      locator: { page: 2, source: 'ocr', image: 2 },
      language: 'zh',
      ocrConfidence: 0.4,
    },
  ]);
  assert.equal(result.diagnostics.source, 'rasterized');
  assert.equal(result.diagnostics.pageCount, 2);
  assert.deepEqual(result.diagnostics.confidenceSummary, {
    count: 2,
    min: 0.4,
    max: 0.8,
    average: 0.6,
  });
  assert.equal(result.diagnostics.needsReview, true);
});

test('structured lines are validated and counted without duplicate line blocks', async () => {
  const parser = createOcrTextParser({
    ocr: async () => ({
      text: '一行\n二行',
      confidence: 0.7,
      lines: [
        { text: '一行', confidence: 0.7, bbox: { x: 0, y: 0, width: 10, height: 5 } },
        '二行',
      ],
      blocks: [{ type: 'paragraph', text: '一行 二行', confidence: 0.65 }],
    }),
  });

  const result = await parser.parse({
    bytes: SYNTHETIC_IMAGE_BYTES,
    mime: 'image/png',
    fileName: 'synthetic-scan.png',
  });

  assert.equal(result.blocks.length, 1);
  assert.equal(result.blocks[0].kind, 'ocr-page');
  assert.equal(result.blocks.some((block) => block.kind === 'ocr-line'), false);
  assert.equal(result.diagnostics.lineCount, 2);
  assert.equal(result.diagnostics.blockCount, 1);
  assert.equal(result.diagnostics.confidenceSummary.average, 0.7);
});

test('OCR injection and rasterizer requirements fail with safe machine codes', async () => {
  assert.throws(() => createOcrTextParser(), (error) => {
    assert.equal(error.code, OCR_ERROR_CODES.NOT_CONFIGURED);
    assert.match(error.message, /requires ocr/);
    return true;
  });
  assert.throws(() => createOcrTextParser({ ocr: 'not-a-function' }), (error) => {
    assert.equal(error.code, OCR_ERROR_CODES.NOT_CONFIGURED);
    return true;
  });

  let ocrCalled = 0;
  const parser = createOcrTextParser({
    ocr: async () => {
      ocrCalled += 1;
      return 'unreachable';
    },
  });
  await assert.rejects(
    parser.parse({
      bytes: SYNTHETIC_PDF_BYTES,
      mime: 'application/pdf',
      fileName: 'synthetic-scan.pdf',
    }),
    (error) => {
      assert.equal(error.code, OCR_ERROR_CODES.RASTERIZER_REQUIRED);
      assert.equal(error.message.includes('synthetic'), false);
      return true;
    },
  );
  // A known non-image MIME wins over a misleading image extension.
  await assert.rejects(
    parser.parse({
      bytes: SYNTHETIC_PDF_BYTES,
      mime: 'application/pdf',
      fileName: 'renamed-as-image.png',
    }),
    (error) => {
      assert.equal(error.code, OCR_ERROR_CODES.RASTERIZER_REQUIRED);
      return true;
    },
  );
  assert.equal(ocrCalled, 0);
});

test('throwing OCR and rasterizer are wrapped without source text or base64', async () => {
  const secret = 'SECRET_OCR_SOURCE_TEXT_MUST_NOT_ESCAPE';
  const encoded = Buffer.from(secret, 'utf8').toString('base64');

  const engineParser = createOcrTextParser({
    ocr: async () => {
      throw new Error(`${secret} ${encoded}`);
    },
  });
  await assert.rejects(
    engineParser.parse({
      bytes: SYNTHETIC_IMAGE_BYTES,
      mime: 'image/png',
      fileName: 'synthetic-scan.png',
    }),
    (error) => {
      assert.equal(error.code, OCR_ERROR_CODES.ENGINE_FAILED);
      assert.equal(error.message.includes(secret), false);
      assert.equal(error.message.includes(encoded), false);
      assert.equal(error.cause, undefined);
      return true;
    },
  );

  const rasterParser = createOcrTextParser({
    rasterize: async () => {
      throw new Error(`${secret} ${encoded}`);
    },
    ocr: async () => 'unreachable',
  });
  await assert.rejects(
    rasterParser.parse({
      bytes: SYNTHETIC_PDF_BYTES,
      mime: 'application/pdf',
      fileName: 'synthetic-scan.pdf',
    }),
    (error) => {
      assert.equal(error.code, OCR_ERROR_CODES.RASTERIZE_FAILED);
      assert.equal(error.message.includes(secret), false);
      assert.equal(error.message.includes(encoded), false);
      assert.equal(error.cause, undefined);
      return true;
    },
  );
});

test('invalid OCR page output fails closed for non-JSON data and oversized metadata', async () => {
  const cases = [
    ['missing text', { confidence: 0.9 }],
    ['non-string text', { text: 42 }],
    ['string page number', { text: 'safe', pageNumber: '1' }],
    ['NaN confidence', { text: 'safe', confidence: Number.NaN }],
    ['NaN metadata confidence', { text: 'safe', metadata: { confidence: Number.NaN } }],
    ['NaN page number', { text: 'safe', pageNumber: Number.NaN }],
    ['infinite confidence', { text: 'safe', confidence: Number.POSITIVE_INFINITY }],
    ['out-of-range confidence', { text: 'safe', confidence: 1.1 }],
    ['function in lines', { text: 'safe', lines: [() => 'nope'] }],
    ['class instance in blocks', { text: 'safe', blocks: [new (class SyntheticBlock {})()] }],
    ['undefined metadata value', { text: 'safe', metadata: { confidence: undefined } }],
    ['oversized metadata string', { text: 'safe', metadata: { raw: 'a'.repeat(200_000) } }],
  ];

  for (const [name, value] of cases) {
    const parser = createOcrTextParser({
      ocr: async () => value,
    });
    await assert.rejects(
      parser.parse({
        bytes: SYNTHETIC_IMAGE_BYTES,
        mime: 'image/png',
        fileName: 'synthetic-scan.png',
      }),
      (error) => {
        assert.match(error.code, /^OCR_/, name);
        assert.equal(error.message.includes('a'.repeat(20)), false, name);
        return true;
      },
      name,
    );
  }

  const cycle = { text: 'safe' };
  cycle.metadata = { cycle };
  const cyclicParser = createOcrTextParser({ ocr: async () => cycle });
  await assert.rejects(
    cyclicParser.parse({
      bytes: SYNTHETIC_IMAGE_BYTES,
      mime: 'image/png',
      fileName: 'synthetic-scan.png',
    }),
    (error) => {
      assert.equal(error.code, OCR_ERROR_CODES.PAGE_OUTPUT_INVALID);
      return true;
    },
  );
});

test('page numbers cannot be duplicated, descending, or outside the page range', async () => {
  const cases = [
    ['duplicate within one result', [
      { pageNumber: 1, text: 'first' },
      { pageNumber: 1, text: 'duplicate' },
    ]],
    ['descending within one result', [
      { pageNumber: 2, text: 'second' },
      { pageNumber: 1, text: 'first' },
    ]],
    ['out of range', [
      { pageNumber: 3, text: 'outside' },
    ]],
    ['duplicate across page calls', 'duplicate-call'],
  ];

  for (const [name, output] of cases) {
    let call = 0;
    const parser = createOcrTextParser({
      rasterize: async () => [Buffer.from('page image one'), Buffer.from('page image two')],
      ocr: pageNumbersOcr(async () => {
        call += 1;
        if (output === 'duplicate-call') {
          return { pageNumber: 1, text: `call ${call}` };
        }
        return { pages: output };
      }),
    });
    await assert.rejects(
      parser.parse({
        bytes: SYNTHETIC_PDF_BYTES,
        mime: 'application/pdf',
        fileName: 'synthetic-scan.pdf',
      }),
      (error) => {
        assert.equal(error.code, OCR_ERROR_CODES.PAGE_NUMBER_INVALID, name);
        return true;
      },
      name,
    );
  }
});

test('resource limits fail closed before returning partial blocks', async () => {
  let ocrCalls = 0;
  const pageLimitParser = createOcrTextParser({
    maxPages: 2,
    rasterize: async () => [
      Buffer.from('page one'),
      Buffer.from('page two'),
      Buffer.from('page three'),
    ],
    ocr: async () => {
      ocrCalls += 1;
      return 'unreachable';
    },
  });
  await assert.rejects(
    pageLimitParser.parse({
      bytes: SYNTHETIC_PDF_BYTES,
      mime: 'application/pdf',
      fileName: 'synthetic-scan.pdf',
    }),
    (error) => {
      assert.equal(error.code, OCR_ERROR_CODES.PAGE_LIMIT_EXCEEDED);
      return true;
    },
  );
  assert.equal(ocrCalls, 0);

  const pageTextParser = createOcrTextParser({
    maxPageTextChars: 4,
    ocr: async () => ({ text: '12345' }),
  });
  await assert.rejects(
    pageTextParser.parse({
      bytes: SYNTHETIC_IMAGE_BYTES,
      mime: 'image/png',
      fileName: 'synthetic-scan.png',
    }),
    (error) => {
      assert.equal(error.code, OCR_ERROR_CODES.PAGE_TEXT_LIMIT_EXCEEDED);
      assert.equal(error.message.includes('12345'), false);
      return true;
    },
  );

  const totalTextParser = createOcrTextParser({
    maxPageTextChars: 10,
    maxTextChars: 5,
    rasterize: async () => [Buffer.from('page one'), Buffer.from('page two')],
    ocr: async ({ pageNumber }) => ({ pageNumber, text: '1234' }),
  });
  await assert.rejects(
    totalTextParser.parse({
      bytes: SYNTHETIC_PDF_BYTES,
      mime: 'application/pdf',
      fileName: 'synthetic-scan.pdf',
    }),
    (error) => {
      assert.equal(error.code, OCR_ERROR_CODES.TEXT_LIMIT_EXCEEDED);
      assert.equal(error.message.includes('1234'), false);
      return true;
    },
  );

  const inputLimitParser = createOcrTextParser({
    maxInputBytes: 4,
    ocr: async () => 'unreachable',
  });
  await assert.rejects(
    inputLimitParser.parse({
      bytes: Buffer.from('12345', 'utf8'),
      mime: 'image/png',
      fileName: 'synthetic-scan.png',
    }),
    (error) => {
      assert.equal(error.code, OCR_ERROR_CODES.INPUT_TOO_LARGE);
      assert.equal(error.message.includes('12345'), false);
      return true;
    },
  );

  const tinyPdfBytes = Buffer.from('%PDF-1.4\n%%EOF\n', 'ascii');
  const pageImageLimitParser = createOcrTextParser({
    maxInputBytes: 16,
    rasterize: async () => [Buffer.from('x'.repeat(17), 'utf8')],
    ocr: async () => 'unreachable',
  });
  await assert.rejects(
    pageImageLimitParser.parse({
      bytes: tinyPdfBytes,
      mime: 'application/pdf',
      fileName: 'synthetic-scan.pdf',
    }),
    (error) => {
      assert.equal(error.code, OCR_ERROR_CODES.INPUT_TOO_LARGE);
      assert.equal(error.detail.kind, 'page-image');
      return true;
    },
  );
});

test('OCR parser commits through the parse job and is searchable', async () => {
  const fixture = createFixture();
  try {
    let ocrCalls = 0;
    fixture.store.registerParser(createOcrTextParser({
      name: 'synthetic-ocr',
      version: '2',
      ocr: async () => {
        ocrCalls += 1;
        return {
          text: '扫描件里的合成标记是 ALPHA-ONLY，不包含真实敏感信息。',
          confidence: 0.88,
          language: 'zh',
        };
      },
    }));

    const received = fixture.store.receiveBytes({
      bytes: SYNTHETIC_IMAGE_BYTES,
      originalName: 'synthetic-scan.png',
      ownerScope: 'lab',
      sensitivity: 1,
    });
    assert.equal(received.status, 'received');
    assert.equal(fixture.store.getDocument(received.documentId).mime, 'image/png');

    const { outcome } = await runParse(fixture, received.documentId);
    assert.equal(outcome.status, 'committed');
    assert.equal(outcome.blockCount, 1);
    assert.ok(outcome.chunkCount >= 1);

    const document = fixture.store.getDocument(received.documentId);
    assert.equal(document.status, 'committed');
    assert.equal(document.parser_profile, 'synthetic-ocr@2');

    const hits = fixture.store.search('ALPHA', { ownerScope: 'lab' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].document_id, received.documentId);
    assert.match(hits[0].text, /ALPHA-ONLY/);
    assert.deepEqual(hits[0].locator.blocks, [{ page: 1, source: 'ocr' }]);

    const artifact = JSON.parse(readFileSync(
      join(fixture.root, 'objects', 'artifacts', received.documentId, 'normalized-v1.json'),
      'utf8',
    ));
    assert.equal(artifact.parserName, 'synthetic-ocr');
    assert.equal(artifact.parserVersion, '2');
    assert.equal(artifact.blocks.length, 1);
    assert.equal(artifact.blocks[0].blockType, 'ocr-page');
    assert.deepEqual(artifact.blocks[0].locator, { page: 1, source: 'ocr' });
    assert.equal(artifact.diagnostics.ocr, true);
    assert.equal(artifact.diagnostics.engine, 'synthetic-ocr');
    assert.equal(JSON.stringify(artifact).includes(SYNTHETIC_IMAGE_BYTES.toString('utf8')), false);
    assert.equal(ocrCalls, 1);
  } finally {
    dispose(fixture);
  }
});

test('OCR parse failure never commits blocks or leaks source text', async () => {
  const fixture = createFixture();
  try {
    const secret = 'SECRET_OCR_SOURCE_TEXT_MUST_NOT_PERSIST';
    const encoded = Buffer.from(secret, 'utf8').toString('base64');
    fixture.store.registerParser(createOcrTextParser({
      name: 'exploding-ocr',
      ocr: async () => {
        throw new Error(`${secret} ${encoded}`);
      },
    }));

    const received = fixture.store.receiveBytes({
      bytes: SYNTHETIC_IMAGE_BYTES,
      originalName: 'synthetic-broken.png',
      ownerScope: 'lab',
    });
    assert.equal(received.status, 'received');

    const { outcome } = await runParse(fixture, received.documentId);
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.error_code, 'PARSER_FAILED');
    assert.equal(outcome.error_json.includes(secret), false);
    assert.equal(outcome.error_json.includes(encoded), false);
    assert.equal(fixture.store.getDocument(received.documentId).status, 'received');
    assert.equal(fixture.store.getDocument(received.documentId).parser_profile, null);
    assert.deepEqual(fixture.store.listChunks(received.documentId), []);
    assert.deepEqual(fixture.store.search(secret), []);
    assert.equal(JSON.stringify(fixture.store.listAudit(received.documentId)).includes(secret), false);
  } finally {
    dispose(fixture);
  }
});

test('OCR registration does not replace the ordinary PDF parser selection', () => {
  const fixture = createFixture();
  try {
    fixture.store.registerParser(createOcrTextParser({
      name: 'synthetic-ocr',
      ocr: async () => 'synthetic OCR text',
    }));

    assert.equal(
      fixture.store.parsers.resolveEntry({
        mime: 'application/pdf',
        fileName: 'synthetic-scan.pdf',
      }),
      null,
    );
    assert.equal(
      fixture.store.parsers.resolveEntry({
        mime: 'image/png',
        fileName: 'synthetic-scan.png',
      }).name,
      'synthetic-ocr',
    );
    assert.equal(
      fixture.store.parsers.resolveEntry({
        fileName: 'synthetic-scan.jpg',
      }).name,
      'synthetic-ocr',
    );

    fixture.store.registerParser(createTextPdfParser({
      name: 'synthetic-text-pdf',
      extractText: () => ({ pages: [] }),
    }));
    assert.equal(
      fixture.store.parsers.resolveEntry({
        mime: 'application/pdf',
        fileName: 'synthetic-scan.pdf',
      }).name,
      'synthetic-text-pdf',
    );
    assert.equal(
      fixture.store.parsers.resolveEntry({
        mime: 'image/jpeg',
        fileName: 'synthetic-scan.jpg',
      }).name,
      'synthetic-ocr',
    );
  } finally {
    dispose(fixture);
  }
});

test('image MIME detection covers PNG, JPEG, WebP, TIFF, and their extensions', () => {
  assert.equal(detectMime(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'opaque.bin'), 'image/png');
  assert.equal(detectMime(Buffer.from([0xff, 0xd8, 0xff]), 'opaque.bin'), 'image/jpeg');
  assert.equal(detectMime(Buffer.from('RIFF0000WEBP', 'ascii'), 'opaque.bin'), 'image/webp');
  assert.equal(detectMime(Buffer.from([0x49, 0x49, 0x2a, 0x00]), 'opaque.bin'), 'image/tiff');
  assert.equal(detectMime(Buffer.from([0x4d, 0x4d, 0x00, 0x2a]), 'opaque.bin'), 'image/tiff');
  assert.equal(detectMime(Buffer.from('opaque bytes', 'utf8'), 'scan.png'), 'image/png');
  assert.equal(detectMime(Buffer.from('opaque bytes', 'utf8'), 'scan.JPG'), 'image/jpeg');
  assert.equal(detectMime(Buffer.from('opaque bytes', 'utf8'), 'scan.jpeg'), 'image/jpeg');
  assert.equal(detectMime(Buffer.from('opaque bytes', 'utf8'), 'scan.webp'), 'image/webp');
  assert.equal(detectMime(Buffer.from('opaque bytes', 'utf8'), 'scan.tif'), 'image/tiff');
  assert.equal(detectMime(Buffer.from('opaque bytes', 'utf8'), 'scan.TIFF'), 'image/tiff');
  assert.equal(detectMime(SYNTHETIC_PDF_BYTES, 'scan.pdf'), 'application/pdf');
});
