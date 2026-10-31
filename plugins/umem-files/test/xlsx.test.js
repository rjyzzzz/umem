import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileStore,
  XLSX_MIME,
  createEnrichHandler,
  createJobRunner,
  createParseHandler,
  createXlsxTextParser,
  detectMime,
  extensionMime,
} from '../src/index.js';

// Synthetic bytes with only a ZIP local-file signature. The injected fake ZIP
// never reads them, and the tests never create or open a real archive.
const ZIP_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00]);
const XLSX_EXTENSION = '.xlsx';

const WORKBOOK_PART = 'xl/workbook.xml';
const RELS_PART = 'xl/_rels/workbook.xml.rels';
const SHARED_PART = 'xl/sharedStrings.xml';
const SHEET1_PART = 'xl/worksheets/sheet1.xml';
const SHEET2_PART = 'xl/worksheets/sheet2.xml';
const WORKSHEET_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet';

const WORKBOOK_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="库存" sheetId="1" r:id="rId1"/>
    <sheet name="汇总" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`;

const RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="${WORKSHEET_REL}" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="${WORKSHEET_REL}" Target="/xl/worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

const SHARED_STRINGS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3">
  <si><t>苹果</t></si>
  <si><t>合成 &amp; 文本</t></si>
  <si><r><t>富</t></r><r><t>文本</t></r><rPh><t>PHONETIC_MUST_BE_IGNORED</t></rPh></si>
</sst>`;

const SHEET1_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1"><v>12</v></c>
      <c r="C1" t="b"><v>1</v></c>
      <c r="D1" t="inlineStr"><is><t>内联</t></is></c>
      <c r="E1"><f>SUM(B1:B2)</f><v>15</v></c>
      <c r="F1" t="str"><f>CONCAT("a","b")</f><v>ab</v></c>
      <c r="G1" t="e"><v>#DIV/0!</v></c>
      <c r="H1"/>
      <c r="I1" t="d"><v>2026-10-25</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>1</v></c>
      <c r="B2" t="b"><v>0</v></c>
      <c r="C2" t="inlineStr"><is><r><t>富</t></r><r><t>内联</t></r></is></c>
      <c r="D2"><f>B1*2</f></c>
      <c r="E2" t="s"><v>2</v></c>
      <c r="F2" t="unknownType"><v>opaque</v></c>
    </row>
    <row r="4">
      <c r="C4" t="inlineStr"><is><t>稀疏</t></is></c>
    </row>
  </sheetData>
</worksheet>`;

const SHEET2_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>2</v></c>
      <c r="B1" t="inlineStr"><is><t>第二表</t></is></c>
    </row>
    <row>
      <c><v>7</v></c>
      <c t="inlineStr"><is><t>无引用</t></is></c>
    </row>
  </sheetData>
</worksheet>`;

function baseParts() {
  return {
    [WORKBOOK_PART]: WORKBOOK_XML,
    [RELS_PART]: RELS_XML,
    [SHARED_PART]: SHARED_STRINGS_XML,
    [SHEET1_PART]: SHEET1_XML,
    [SHEET2_PART]: SHEET2_XML,
  };
}

function partsWithout(...names) {
  const parts = baseParts();
  for (const name of names) delete parts[name];
  return parts;
}

function createFakeZip(parts = baseParts(), options = {}) {
  const calls = { loadAsync: [], file: [], async: [] };
  const archive = {
    file(name) {
      calls.file.push(name);
      if (options.fileError) throw options.fileError;
      if (!Object.prototype.hasOwnProperty.call(parts, name)) return null;
      return {
        async(type) {
          calls.async.push({ name, type });
          const value = parts[name];
          if (value instanceof Error) throw value;
          return value;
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

function parserFor(parts, options = {}) {
  const fake = createFakeZip(parts, options);
  return {
    ...fake,
    parser: createXlsxTextParser({
      zip: fake.zip,
      name: 'synthetic-xlsx',
      version: '2',
      ...options.parser,
    }),
  };
}

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'umem-files-xlsx-test-'));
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

async function expectCode(promise, code, messagePattern) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code);
    if (messagePattern) assert.match(error.message, messagePattern);
    assert.doesNotMatch(error.message, /SECRET_SOURCE_TEXT|PHONETIC_MUST_BE_IGNORED/);
    return true;
  });
}

test('xlsx parser extracts shared strings, multi-sheet rows, cell types, and locators', async () => {
  const fake = createFakeZip();
  const parser = createXlsxTextParser({ zip: fake.zip, name: 'synthetic-xlsx', version: '2' });

  assert.equal(parser.name, 'synthetic-xlsx');
  assert.equal(parser.version, '2');
  assert.equal(parser.mime, XLSX_MIME);
  assert.deepEqual(parser.extensions, [XLSX_EXTENSION]);

  const pending = parser.parse({ bytes: ZIP_BYTES, fileName: 'synthetic.xlsx' });
  assert.equal(typeof pending.then, 'function');
  const result = await pending;

  assert.deepEqual(fake.calls.loadAsync, [ZIP_BYTES]);
  assert.deepEqual(fake.calls.file, [
    WORKBOOK_PART,
    RELS_PART,
    SHARED_PART,
    SHEET1_PART,
    SHEET2_PART,
  ]);
  assert.deepEqual(fake.calls.async.map((call) => call.type), ['string', 'string', 'string', 'string', 'string']);

  assert.equal(result.parserName, 'synthetic-xlsx');
  assert.equal(result.parserVersion, '2');
  assert.deepEqual(result.blocks.map((block) => ({
    blockType: block.blockType,
    kind: block.kind,
    text: block.text,
    locator: block.locator,
  })), [
    {
      blockType: 'table-row',
      kind: 'table-row',
      text: '苹果\t12\tTRUE\t内联\t15\tab\t#DIV/0!\t\t2026-10-25',
      locator: {
        part: SHEET1_PART,
        sheet: '库存',
        sheetIndex: 1,
        row: 1,
        range: 'A1:I1',
        cells: ['A1', 'B1', 'C1', 'D1', 'E1', 'F1', 'G1', 'I1'],
      },
    },
    {
      blockType: 'table-row',
      kind: 'table-row',
      text: '合成 & 文本\tFALSE\t富内联\t[formula] B1*2\t富文本\topaque',
      locator: {
        part: SHEET1_PART,
        sheet: '库存',
        sheetIndex: 1,
        row: 2,
        range: 'A2:F2',
        cells: ['A2', 'B2', 'C2', 'D2', 'E2', 'F2'],
      },
    },
    {
      blockType: 'table-row',
      kind: 'table-row',
      text: '稀疏',
      locator: {
        part: SHEET1_PART,
        sheet: '库存',
        sheetIndex: 1,
        row: 4,
        range: 'C4:C4',
        cells: ['C4'],
      },
    },
    {
      blockType: 'table-row',
      kind: 'table-row',
      text: '富文本\t第二表',
      locator: {
        part: SHEET2_PART,
        sheet: '汇总',
        sheetIndex: 2,
        row: 1,
        range: 'A1:B1',
        cells: ['A1', 'B1'],
      },
    },
    {
      blockType: 'table-row',
      kind: 'table-row',
      text: '7\t无引用',
      locator: {
        part: SHEET2_PART,
        sheet: '汇总',
        sheetIndex: 2,
        row: 2,
        range: 'A2:B2',
        cells: ['A2', 'B2'],
      },
    },
  ]);

  // Shared strings are decoded once, rich-text runs are concatenated, and
  // phonetic hints are ignored. Cached formula values are used instead of
  // evaluating the formula; an uncached formula stays inert text.
  assert.equal(result.blocks[0].text.includes('PHONETIC_MUST_BE_IGNORED'), false);
  assert.equal(result.blocks[1].text.includes('[formula] B1*2'), true);

  assert.deepEqual(result.diagnostics, {
    format: 'xlsx',
    workbookPart: WORKBOOK_PART,
    relationshipsPart: RELS_PART,
    sharedStringsPart: SHARED_PART,
    sheetCount: 2,
    rowCount: 5,
    blockCount: 5,
    cellCount: 19,
    sharedStringCount: 3,
    textFound: true,
    adapter: 'synthetic-xlsx',
  });
});

test('xlsx parser rejects DOCTYPE, scripts, unsafe paths, and external relationships', async () => {
  {
    const { parser } = parserFor({
      ...baseParts(),
      [WORKBOOK_PART]: '<!DOCTYPE workbook [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><workbook/>',
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'XLSX_XML_UNSAFE', /DOCTYPE/);
  }

  {
    const { parser } = parserFor({
      ...baseParts(),
      [SHEET1_PART]: SHEET1_XML.replace('</worksheet>', '<script>alert(1)</script></worksheet>'),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'XLSX_XML_UNSAFE', /forbidden|script/);
  }

  for (const target of ['../secret.xml', '/etc/passwd', 'word/document.xml', 'worksheets/../../secret.xml']) {
    const { parser, calls } = parserFor({
      ...baseParts(),
      [RELS_PART]: RELS_XML.replace('worksheets/sheet1.xml', target),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'XLSX_SHEET_PATH_INVALID', /outside|unsafe/);
    assert.equal(calls.file.includes(target), false);
    assert.equal(calls.file.includes('xl/worksheets/sheet1.xml'), false);
  }

  {
    const { parser, calls } = parserFor({
      ...baseParts(),
      [RELS_PART]: RELS_XML.replace(
        `<Relationship Id="rId1" Type="${WORKSHEET_REL}" Target="worksheets/sheet1.xml"/>`,
        `<Relationship Id="rId1" Type="${WORKSHEET_REL}" Target="https://example.test/sheet1.xml" TargetMode="External"/>`,
      ),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'XLSX_RELATIONSHIP_EXTERNAL', /external/);
    assert.equal(calls.file.includes('https://example.test/sheet1.xml'), false);
  }
});

test('missing workbook, relationships, sheet part, and unknown relationships are diagnostic', async () => {
  {
    const { parser } = parserFor(partsWithout(WORKBOOK_PART));
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'XLSX_WORKBOOK_MISSING', /workbook\.xml/);
  }
  {
    const { parser } = parserFor(partsWithout(RELS_PART));
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'XLSX_WORKBOOK_RELS_MISSING', /workbook\.xml\.rels/);
  }
  {
    const { parser } = parserFor(partsWithout(SHEET2_PART));
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'XLSX_SHEET_MISSING', /sheet2\.xml/);
  }
  {
    const { parser } = parserFor({
      ...baseParts(),
      [WORKBOOK_PART]: WORKBOOK_XML.replace('r:id="rId1"', 'r:id="rIdMissing"'),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'XLSX_RELATIONSHIP_MISSING', /missing relationship/);
  }
  {
    const { parser } = parserFor({
      ...baseParts(),
      [RELS_PART]: RELS_XML.replace(
        `Type="${WORKSHEET_REL}" Target="worksheets/sheet1.xml"`,
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chartsheet" Target="worksheets/sheet1.xml"',
      ),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'XLSX_RELATIONSHIP_UNSUPPORTED', /worksheet relationship/);
  }
  {
    const { parser } = parserFor({
      ...baseParts(),
      [RELS_PART]: RELS_XML.replace('Id="rId1"', 'Id="rId1" Id="rId1"'),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'XLSX_XML_INVALID', /duplicated/);
  }
});

test('malformed XML, oversized parts, and bad shared-string references fail closed', async () => {
  {
    const { parser } = parserFor({
      ...baseParts(),
      [SHEET1_PART]: '<worksheet><sheetData><row r="1"><c r="A1"><v>SECRET_SOURCE_TEXT',
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'XLSX_XML_INVALID', /unclosed|mismatched/);
  }

  {
    const { parser } = parserFor(baseParts(), { parser: { maxPartBytes: 64 } });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'XLSX_PART_TOO_LARGE', /maxPartBytes/);
  }

  {
    const { parser } = parserFor(partsWithout(SHARED_PART));
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'XLSX_SHARED_STRINGS_MISSING', /sharedStrings/);
  }

  {
    const { parser } = parserFor({
      ...baseParts(),
      [SHEET1_PART]: SHEET1_XML.replace('<c r="A1" t="s"><v>0</v></c>', '<c r="A1" t="s"><v>99</v></c>'),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'XLSX_SHARED_STRING_INVALID', /shared string/);
  }

  {
    const { parser } = parserFor({
      ...baseParts(),
      [SHEET1_PART]: SHEET1_XML.replace('<c r="A2" t="s"><v>1</v></c>', '<c r="A2" t="s"><v>nope</v></c>'),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'XLSX_SHARED_STRING_INVALID', /shared-string index/);
  }
});

test('xlsx parser validates injection, bytes, ZIP failures, and optional shared strings', async () => {
  assert.throws(() => createXlsxTextParser(), /JSZip-like zip with loadAsync/);
  assert.throws(() => createXlsxTextParser({ zip: {} }), /loadAsync/);
  assert.throws(
    () => createXlsxTextParser({ zip: createFakeZip().zip, maxPartBytes: 0 }),
    /maxPartBytes/,
  );

  const noSharedParts = {
    ...partsWithout(SHARED_PART),
    [SHEET1_PART]: SHEET1_XML
      .replace('<c r="A1" t="s"><v>0</v></c>', '<c r="A1" t="inlineStr"><is><t>苹果</t></is></c>')
      .replace('<c r="A2" t="s"><v>1</v></c>', '<c r="A2" t="inlineStr"><is><t>合成 &amp; 文本</t></is></c>')
      .replace('<c r="E2" t="s"><v>2</v></c>', '<c r="E2" t="inlineStr"><is><t>富文本</t></is></c>'),
    [SHEET2_PART]: SHEET2_XML.replace(
      '<c r="A1" t="s"><v>2</v></c>',
      '<c r="A1" t="inlineStr"><is><t>富文本</t></is></c>',
    ),
  };
  const noShared = parserFor(noSharedParts);
  const noSharedResult = await noShared.parser.parse({ bytes: ZIP_BYTES });
  assert.equal(noSharedResult.diagnostics.sharedStringsPart, null);
  assert.equal(noSharedResult.diagnostics.sharedStringCount, 0);
  assert.deepEqual(noSharedResult.blocks.map((block) => block.text), [
    '苹果\t12\tTRUE\t内联\t15\tab\t#DIV/0!\t\t2026-10-25',
    '合成 & 文本\tFALSE\t富内联\t[formula] B1*2\t富文本\topaque',
    '稀疏',
    '富文本\t第二表',
    '7\t无引用',
  ]);

  const badBytes = createXlsxTextParser({ zip: createFakeZip().zip });
  await assert.rejects(badBytes.parse({ bytes: 'not bytes' }), /Buffer or Uint8Array/);

  const unreadable = parserFor(baseParts(), { loadError: new Error('synthetic zip failure') });
  await expectCode(unreadable.parser.parse({ bytes: ZIP_BYTES }), 'XLSX_ARCHIVE_INVALID', /ZIP container/);

  const badType = parserFor({
    ...baseParts(),
    [WORKBOOK_PART]: Buffer.from('<workbook/>'),
  });
  await expectCode(badType.parser.parse({ bytes: ZIP_BYTES }), 'XLSX_PART_NOT_TEXT', /not text/);
});

test('xlsx parser enforces unique row addresses and consistent cell locator order', async () => {
  {
    const { parser } = parserFor({
      ...baseParts(),
      [SHEET1_PART]: '<worksheet><sheetData>'
        + '<row r="1"><c r="A1"><v>1</v></c></row>'
        + '<row r="1"><c r="A1"><v>2</v></c></row>'
        + '</sheetData></worksheet>',
    });
    await expectCode(
      parser.parse({ bytes: ZIP_BYTES }),
      'XLSX_CELL_REFERENCE_INVALID',
      /strictly increasing/,
    );
  }

  {
    const { parser } = parserFor({
      ...baseParts(),
      [SHEET1_PART]: '<worksheet><sheetData>'
        + '<row r="2"><c r="A2"><v>2</v></c></row>'
        + '<row r="1"><c r="A1"><v>1</v></c></row>'
        + '</sheetData></worksheet>',
    });
    await expectCode(
      parser.parse({ bytes: ZIP_BYTES }),
      'XLSX_CELL_REFERENCE_INVALID',
      /strictly increasing/,
    );
  }

  {
    const { parser } = parserFor({
      ...baseParts(),
      [SHEET1_PART]: '<worksheet><sheetData>'
        + '<row r="1048576"><c r="A1048576"><v>1</v></c></row>'
        + '<row><c><v>2</v></c></row>'
        + '</sheetData></worksheet>',
    });
    await expectCode(
      parser.parse({ bytes: ZIP_BYTES }),
      'XLSX_CELL_REFERENCE_INVALID',
      /outside Excel limits/,
    );
  }

  {
    const { parser } = parserFor({
      ...baseParts(),
      [SHEET1_PART]: '<worksheet><sheetData>'
        + '<row r="1"><c r="B1"><v>b</v></c><c r="A1"><v>a</v></c></row>'
        + '</sheetData></worksheet>',
    });
    const result = await parser.parse({ bytes: ZIP_BYTES });
    const sheetOneBlocks = result.blocks.filter((block) => block.locator.part === SHEET1_PART);
    assert.equal(sheetOneBlocks.length, 1);
    assert.equal(sheetOneBlocks[0].text, 'a\tb');
    assert.equal(sheetOneBlocks[0].locator.range, 'A1:B1');
    assert.deepEqual(sheetOneBlocks[0].locator.cells, ['A1', 'B1']);
  }
});

test('XLSX bytes route through MIME detection and parse async to committed FTS without enrichment', async () => {
  const fixture = createFixture();
  const { store, root } = fixture;
  try {
    let enricherCalls = 0;
    const fake = createFakeZip();
    store.registerParser(createXlsxTextParser({
      zip: fake.zip,
      name: 'synthetic-xlsx',
      version: '2',
    }));

    assert.equal(XLSX_MIME, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.equal(detectMime(ZIP_BYTES, 'synthetic.xlsx'), XLSX_MIME);
    assert.equal(detectMime(ZIP_BYTES, 'UPPER.XLSX'), XLSX_MIME);
    assert.equal(detectMime(ZIP_BYTES, 'macro.xlsm'), 'application/zip');
    assert.equal(detectMime(ZIP_BYTES, 'template.xltm'), 'application/zip');
    assert.equal(extensionMime('template.xltm'), 'application/vnd.ms-excel.template.macroEnabled.12');

    assert.deepEqual(
      store.receiveBytes({ bytes: ZIP_BYTES, originalName: 'macro.xlsm' }),
      { status: 'rejected', reason: 'ACTIVE_CONTENT_UNSUPPORTED', documentId: null },
    );
    assert.deepEqual(
      store.receiveBytes({ bytes: ZIP_BYTES, originalName: 'template.xltm' }),
      { status: 'rejected', reason: 'ACTIVE_CONTENT_UNSUPPORTED', documentId: null },
    );

    const received = store.receiveBytes({
      bytes: ZIP_BYTES,
      originalName: 'synthetic.xlsx',
      ownerScope: 'lab',
      sensitivity: 1,
    });
    assert.equal(received.status, 'received');
    assert.equal(received.deduped, false);
    const document = store.getDocument(received.documentId);
    assert.equal(document.status, 'received');
    assert.equal(document.mime, XLSX_MIME);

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
            throw new Error('enricher must not be called by the XLSX parse path');
          },
        }),
      },
    });
    const outcome = await runner.runOnce();

    assert.equal(outcome.status, 'committed');
    assert.equal(outcome.documentId, received.documentId);
    assert.equal(outcome.blockCount, 5);
    assert.ok(outcome.chunkCount >= 1);
    assert.equal(store.getJob(job.id).status, 'succeeded');
    assert.equal(store.getDocument(received.documentId).status, 'committed');
    assert.equal(store.getDocument(received.documentId).parser_profile, 'synthetic-xlsx@2');

    const hits = store.search('稀疏', { ownerScope: 'lab' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].document_id, received.documentId);
    assert.equal(hits[0].locator.blocks.length, 5);
    assert.deepEqual(
      hits[0].locator.blocks.find((block) => block.sheet === '库存' && block.row === 4),
      {
        part: SHEET1_PART,
        sheet: '库存',
        sheetIndex: 1,
        row: 4,
        range: 'C4:C4',
        cells: ['C4'],
      },
    );

    assert.equal(enricherCalls, 0);
    assert.deepEqual(store.listJobs({ stage: 'enrich' }), []);
    assert.equal(store.listChunks(received.documentId).every(
      (chunk) => chunk.enrichment_status === 'pending',
    ), true);

    const artifact = JSON.parse(readFileSync(
      join(root, 'objects', 'artifacts', received.documentId, 'normalized-v1.json'),
      'utf8',
    ));
    assert.equal(artifact.parserName, 'synthetic-xlsx');
    assert.equal(artifact.parserVersion, '2');
    assert.equal(artifact.blocks.length, 5);
    assert.deepEqual(artifact.blocks.map((block) => block.locator.sheet), [
      '库存', '库存', '库存', '汇总', '汇总',
    ]);
    assert.deepEqual(artifact.blocks.map((block) => block.locator.row), [1, 2, 4, 1, 2]);
    assert.equal(artifact.blocks[0].locator.range, 'A1:I1');
  } finally {
    dispose(fixture);
  }
});

test('XLSX parse failures leave the document received and expose no XML source text', async () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    const fake = createFakeZip({
      ...baseParts(),
      [SHEET1_PART]: '<worksheet><sheetData><row r="1"><c r="A1"><v>SECRET_SOURCE_TEXT',
    });
    store.registerParser(createXlsxTextParser({ zip: fake.zip }));

    const received = store.receiveBytes({
      bytes: ZIP_BYTES,
      originalName: 'broken.xlsx',
      ownerScope: 'lab',
    });
    store.enqueueJob(received.documentId, 'parse', `parse:${received.documentId}`);
    fixture.clock.value = 2_000;
    const runner = createJobRunner({
      store,
      now: () => fixture.clock.value,
      leaseMs: 5_000,
      handlers: { parse: createParseHandler({ store }) },
    });
    const outcome = await runner.runOnce();

    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.error_code, 'PARSER_FAILED');
    assert.equal(outcome.error_json.includes('SECRET_SOURCE_TEXT'), false);
    assert.equal(store.getDocument(received.documentId).status, 'received');
    assert.deepEqual(store.listChunks(received.documentId), []);
    assert.deepEqual(store.search('SECRET_SOURCE_TEXT'), []);
  } finally {
    dispose(fixture);
  }
});
