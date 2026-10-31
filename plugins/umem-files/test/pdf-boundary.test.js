import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStore, createTextPdfParser } from '../src/index.js';

const SYNTHETIC_PDF_BYTES = Buffer.from(
  '%PDF-1.4\n% synthetic offline test document\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n',
  'ascii',
);

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'umem-files-pdf-test-'));
}

test('PDF remains explicitly unsupported until a local adapter is registered', () => {
  const root = tempRoot();
  const store = new FileStore({ dbPath: join(root, 'files.db'), storageRoot: join(root, 'objects') });
  try {
    const source = join(root, 'synthetic.pdf');
    writeFileSync(source, SYNTHETIC_PDF_BYTES);
    const result = store.ingestFile({ sourcePath: source, originalName: 'synthetic.pdf' });

    assert.equal(result.status, 'rejected');
    assert.equal(result.reason, 'UNSUPPORTED_PARSER');
    assert.ok(result.documentId);

    const document = store.getDocument(result.documentId);
    assert.equal(document.mime, 'application/pdf');
    assert.equal(document.status, 'rejected');
    assert.equal(document.parser_profile, null);
    assert.deepEqual(store.search('synthetic'), []);

    const audit = store.listAudit(result.documentId);
    assert.ok(audit.some((row) => {
      if (row.action !== 'status') return false;
      return JSON.parse(row.detail_json).code === 'UNSUPPORTED_PARSER';
    }));
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('text-PDF adapter boundary preserves page locators and diagnostics', () => {
  const root = tempRoot();
  const store = new FileStore({ dbPath: join(root, 'files.db'), storageRoot: join(root, 'objects') });
  try {
    const calls = [];
    store.registerParser(createTextPdfParser({
      name: 'synthetic-text-pdf',
      version: '2',
      extractText(input) {
        calls.push(input);
        return {
          pages: [
            {
              pageNumber: 1,
              text: '合成 PDF 第一页。',
              locator: { block: 'top' },
              metadata: { synthetic: true },
            },
            { pageNumber: 2, text: '合成 PDF 第二页。' },
          ],
          diagnostics: { extractor: 'fake-local', encrypted: false },
        };
      },
    }));

    const source = join(root, 'synthetic.pdf');
    writeFileSync(source, SYNTHETIC_PDF_BYTES);
    const result = store.ingestFile({ sourcePath: source, originalName: 'synthetic.pdf', sensitivity: 1 });

    assert.equal(result.status, 'committed');
    assert.equal(result.blockCount, 2);
    assert.equal(result.chunkCount, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].fileName, 'synthetic.pdf');
    assert.equal(calls[0].mime, 'application/pdf');
    assert.deepEqual(calls[0].bytes, SYNTHETIC_PDF_BYTES);

    const document = store.getDocument(result.documentId);
    assert.equal(document.parser_profile, 'synthetic-text-pdf@2');
    assert.equal(document.mime, 'application/pdf');

    const artifact = JSON.parse(readFileSync(
      join(root, 'objects', 'artifacts', result.documentId, 'normalized-v1.json'),
      'utf8',
    ));
    assert.deepEqual(artifact.blocks.map((block) => block.locator), [
      { fileName: 'synthetic.pdf', page: 1, block: 'top' },
      { fileName: 'synthetic.pdf', page: 2 },
    ]);
    assert.deepEqual(artifact.diagnostics, {
      extractor: 'fake-local',
      encrypted: false,
      format: 'pdf',
      pageCount: 2,
      textFound: true,
      adapter: 'synthetic-text-pdf',
    });

    const hits = store.search('合成');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].document_id, result.documentId);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('text-PDF boundary fails closed on invalid, async, or empty extraction', () => {
  assert.throws(() => createTextPdfParser(), /requires extractText/);

  const asyncParser = createTextPdfParser({ extractText: async () => ({ pages: [] }) });
  assert.throws(
    () => asyncParser.parse({ bytes: SYNTHETIC_PDF_BYTES, fileName: 'synthetic.pdf' }),
    /must be synchronous/,
  );

  const emptyParser = createTextPdfParser({ extractText: () => ({ pages: [] }) });
  const parsed = emptyParser.parse({ bytes: SYNTHETIC_PDF_BYTES, fileName: 'synthetic.pdf' });
  assert.deepEqual(parsed.blocks, []);
  assert.equal(parsed.diagnostics.pageCount, 0);
  assert.equal(parsed.diagnostics.textFound, false);
});

test('textless PDF commits diagnostics without inventing blocks', () => {
  const root = tempRoot();
  const store = new FileStore({ dbPath: join(root, 'files.db'), storageRoot: join(root, 'objects') });
  try {
    store.registerParser(createTextPdfParser({
      extractText: () => ({ pages: [], diagnostics: { extractor: 'fake-local', scanned: true } }),
    }));

    const source = join(root, 'textless.pdf');
    writeFileSync(source, SYNTHETIC_PDF_BYTES);
    const result = store.ingestFile({ sourcePath: source, originalName: 'textless.pdf' });

    assert.equal(result.status, 'committed');
    assert.equal(result.blockCount, 0);
    assert.equal(result.chunkCount, 0);
    assert.equal(store.search('synthetic').length, 0);

    const artifact = JSON.parse(readFileSync(
      join(root, 'objects', 'artifacts', result.documentId, 'normalized-v1.json'),
      'utf8',
    ));
    assert.deepEqual(artifact.blocks, []);
    assert.deepEqual(artifact.diagnostics, {
      extractor: 'fake-local',
      scanned: true,
      format: 'pdf',
      pageCount: 0,
      textFound: false,
      adapter: 'text-pdf',
    });
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
