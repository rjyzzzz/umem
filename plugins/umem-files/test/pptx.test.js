import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileStore,
  PPTX_MIME,
  createEnrichHandler,
  createJobRunner,
  createParseHandler,
  createPptxTextParser,
  detectMime,
  extensionMime,
} from '../src/index.js';

const PPTM_MIME = 'application/vnd.ms-powerpoint.presentation.macroEnabled.12';
const POTM_MIME = 'application/vnd.ms-powerpoint.template.macroEnabled.12';

// Synthetic bytes with only a ZIP local-file signature. The injected fake ZIP
// never reads them, and the tests never create or open a real archive.
const ZIP_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00]);

const PRESENTATION_PART = 'ppt/presentation.xml';
const RELS_PART = 'ppt/_rels/presentation.xml.rels';
const SLIDE2_PART = 'ppt/slides/slide2.xml';
const SLIDE5_PART = 'ppt/slides/slide5.xml';
const SLIDE9_PART = 'ppt/slides/slide9.xml';
const SLIDE2_RELS = 'ppt/slides/_rels/slide2.xml.rels';
const SLIDE5_RELS = 'ppt/slides/_rels/slide5.xml.rels';
const SLIDE9_RELS = 'ppt/slides/_rels/slide9.xml.rels';

const SLIDE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide';
const LAYOUT_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout';
const MASTER_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster';
const NOTES_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide';
const IMAGE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image';
const HYPERLINK_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink';
const OLE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/package';
const UNKNOWN_REL = 'http://schemas.example.test/relationships/unknown';
const EXTERNAL_URL = 'https://example.test/private-deck-link-7f3a?token=SECRET_URL_TOKEN';

const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
  + 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" '
  + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

const PRESENTATION_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation ${NS}>
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId2"/>
    <p:sldId id="257" r:id="rId5"/>
    <p:sldId id="258" r:id="rId9"/>
  </p:sldIdLst>
</p:presentation>`;

const PRESENTATION_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="${MASTER_REL}" Target="slideMasters/slideMaster1.xml"/>
  <Relationship Id="rId2" Type="${SLIDE_REL}" Target="slides/slide2.xml"/>
  <Relationship Id="rId5" Type="${SLIDE_REL}" Target="/ppt/slides/slide5.xml"/>
  <Relationship Id="rId9" Type="${SLIDE_REL}" Target="ppt/slides/slide9.xml"/>
  <Relationship Id="rId10" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>
</Relationships>`;

const SLIDE2_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="${LAYOUT_REL}" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="${MASTER_REL}" Target="../slideMasters/slideMaster1.xml"/>
  <Relationship Id="rId3" Type="${NOTES_REL}" Target="../notesSlides/notesSlide1.xml"/>
  <Relationship Id="rId4" Type="${IMAGE_REL}" Target="../media/image1.png" TargetMode="Internal"/>
</Relationships>`;

const SLIDE2_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld ${NS}>
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:p><a:r><a:t>合成演示 &amp; 标题</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Body 2"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody>
          <a:bodyPr/>
          <a:p>
            <a:r><a:t xml:space="preserve">第一行</a:t></a:r>
            <a:br/>
            <a:r><a:t>第二行 &lt;标签&gt;</a:t></a:r>
          </a:p>
          <a:p><a:r><a:t>第二段 &#20320;&#x597d;</a:t></a:r></a:p>
          <a:p><a:r><a:t>   </a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
      <p:grpSp>
        <p:nvGrpSpPr><p:cNvPr id="4" name="Group 3"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
        <p:grpSpPr/>
        <p:sp>
          <p:nvSpPr><p:cNvPr id="5" name="Grouped Text"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
          <p:spPr/>
          <p:txBody><a:bodyPr/><a:p><a:r><a:t>组内文本</a:t></a:r></a:p></p:txBody>
        </p:sp>
      </p:grpSp>
      <p:graphicFrame>
        <p:nvGraphicFramePr><p:cNvPr id="6" name="Table 4"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
        <p:xfrm/>
        <a:graphic>
          <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">
            <a:tbl>
              <a:tblPr/>
              <a:tblGrid><a:gridCol w="2000"/><a:gridCol w="4000"/></a:tblGrid>
              <a:tr h="100">
                <a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>姓名</a:t></a:r></a:p></a:txBody></a:tc>
                <a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>值</a:t></a:r></a:p></a:txBody></a:tc>
              </a:tr>
              <a:tr h="100">
                <a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>合成</a:t></a:r></a:p></a:txBody></a:tc>
                <a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>&amp; 实体</a:t></a:r></a:p></a:txBody></a:tc>
              </a:tr>
              <a:tr h="100">
                <a:tc><a:txBody><a:bodyPr/><a:p/></a:txBody></a:tc>
                <a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t> </a:t></a:r></a:p></a:txBody></a:tc>
              </a:tr>
            </a:tbl>
          </a:graphicData>
        </a:graphic>
      </p:graphicFrame>
    </p:spTree>
  </p:cSld>
</p:sld>`;

const SLIDE5_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld ${NS}>
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title 2"/><p:cNvSpPr/><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:p><a:r><a:t>第二页</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Body 3"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody>
          <a:bodyPr/>
          <a:p><a:r><a:t>要点一</a:t></a:r></a:p>
          <a:p><a:r><a:t>要点二</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`;

const SLIDE9_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld ${NS}>
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Body 4"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:p><a:r><a:t>尾声</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`;

function baseParts() {
  return {
    [PRESENTATION_PART]: PRESENTATION_XML,
    [RELS_PART]: PRESENTATION_RELS_XML,
    [SLIDE2_PART]: SLIDE2_XML,
    [SLIDE2_RELS]: SLIDE2_RELS_XML,
    [SLIDE5_PART]: SLIDE5_XML,
    [SLIDE9_PART]: SLIDE9_XML,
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
    parser: createPptxTextParser({
      zip: fake.zip,
      name: 'synthetic-pptx',
      version: '2',
      ...options.parser,
    }),
  };
}

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'umem-files-pptx-test-'));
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
    assert.doesNotMatch(error.message, /SECRET_SOURCE_TEXT|合成演示|第二行/);
    return true;
  });
}

const EXPECTED_BLOCKS = [
  {
    kind: 'slide',
    text: '合成演示 & 标题',
    locator: { part: SLIDE2_PART, slide: 2, slideIndex: 1, shape: 1, paragraph: 1 },
  },
  {
    kind: 'text',
    text: '第一行\n第二行 <标签>',
    locator: { part: SLIDE2_PART, slide: 2, slideIndex: 1, shape: 2, paragraph: 1 },
  },
  {
    kind: 'text',
    text: '第二段 你好',
    locator: { part: SLIDE2_PART, slide: 2, slideIndex: 1, shape: 2, paragraph: 2 },
  },
  {
    kind: 'text',
    text: '组内文本',
    locator: { part: SLIDE2_PART, slide: 2, slideIndex: 1, shape: 3, paragraph: 1 },
  },
  {
    kind: 'table',
    text: '姓名\t值',
    locator: { part: SLIDE2_PART, slide: 2, slideIndex: 1, table: 1, row: 1, cells: [1, 2] },
  },
  {
    kind: 'table',
    text: '合成\t& 实体',
    locator: { part: SLIDE2_PART, slide: 2, slideIndex: 1, table: 1, row: 2, cells: [1, 2] },
  },
  {
    kind: 'slide',
    text: '第二页',
    locator: { part: SLIDE5_PART, slide: 5, slideIndex: 2, shape: 1, paragraph: 1 },
  },
  {
    kind: 'text',
    text: '要点一',
    locator: { part: SLIDE5_PART, slide: 5, slideIndex: 2, shape: 2, paragraph: 1 },
  },
  {
    kind: 'text',
    text: '要点二',
    locator: { part: SLIDE5_PART, slide: 5, slideIndex: 2, shape: 2, paragraph: 2 },
  },
  {
    kind: 'text',
    text: '尾声',
    locator: { part: SLIDE9_PART, slide: 9, slideIndex: 3, shape: 1, paragraph: 1 },
  },
];

test('pptx parser extracts ordered titles, text boxes, line breaks, tables, and locators', async () => {
  const fake = createFakeZip();
  const parser = createPptxTextParser({ zip: fake.zip, name: 'synthetic-pptx', version: '2' });

  assert.equal(parser.name, 'synthetic-pptx');
  assert.equal(parser.version, '2');
  assert.equal(parser.mime, PPTX_MIME);
  assert.deepEqual(parser.extensions, ['.pptx']);

  const pending = parser.parse({ bytes: ZIP_BYTES, fileName: 'synthetic.pptx' });
  assert.equal(typeof pending.then, 'function');
  const result = await pending;

  assert.deepEqual(fake.calls.loadAsync, [ZIP_BYTES]);
  assert.deepEqual(fake.calls.file, [
    PRESENTATION_PART,
    RELS_PART,
    SLIDE2_PART,
    SLIDE2_RELS,
    SLIDE5_PART,
    SLIDE5_RELS,
    SLIDE9_PART,
    SLIDE9_RELS,
  ]);
  assert.deepEqual(fake.calls.async.map((call) => call.type), Array(6).fill('string'));

  assert.equal(result.parserName, 'synthetic-pptx');
  assert.equal(result.parserVersion, '2');
  assert.deepEqual(result.blocks.map((block) => ({
    ordinal: block.ordinal,
    blockType: block.blockType,
    kind: block.kind,
    text: block.text,
    locator: block.locator,
  })), EXPECTED_BLOCKS.map((block, ordinal) => ({
    ordinal,
    blockType: block.kind,
    ...block,
  })));

  assert.deepEqual(result.diagnostics, {
    format: 'pptx',
    presentationPart: PRESENTATION_PART,
    relationshipsPart: RELS_PART,
    slideCount: 3,
    blockCount: 10,
    slideBlockCount: 2,
    textBlockCount: 6,
    tableCount: 1,
    tableRowCount: 2,
    textFound: true,
    externalLinksIgnored: 0,
    needsReview: false,
    adapter: 'synthetic-pptx',
  });
});

test('pptx parser rejects DOCTYPE, processing instructions, dangerous elements, and bad entities', async () => {
  {
    const { parser } = parserFor({
      ...baseParts(),
      [PRESENTATION_PART]: '<!DOCTYPE p:presentation [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><p:presentation/>',
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_XML_UNSAFE', /DOCTYPE/);
  }

  {
    const { parser } = parserFor({
      ...baseParts(),
      [SLIDE2_PART]: SLIDE2_XML.replace(/^<\?xml[^?]*\?>/, '<?evil value="x"?>'),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_XML_UNSAFE', /processing instruction/);
  }

  for (const dangerous of [
    '<script>alert(1)</script>',
    '<p:oleObj/>',
    '<mc:AlternateContent/>',
    '<object/>',
    '<embed/>',
  ]) {
    const { parser, calls } = parserFor({
      ...baseParts(),
      [SLIDE2_PART]: SLIDE2_XML.replace('</p:spTree>', `${dangerous}</p:spTree>`),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_XML_UNSAFE', /forbidden/);
    assert.equal(calls.async.some((call) => call.name === SLIDE5_PART), false);
  }

  {
    const { parser } = parserFor({
      ...baseParts(),
      [SLIDE2_PART]: SLIDE2_XML.replace('合成演示 &amp; 标题', 'SECRET_SOURCE_TEXT &unknown;'),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_XML_INVALID', /entity/);
  }
});

test('pptx parser rejects external relationships, unsafe targets, and path traversal before reading slides', async () => {
  {
    const { parser, calls } = parserFor({
      ...baseParts(),
      [RELS_PART]: PRESENTATION_RELS_XML.replace(
        `Target="slides/slide2.xml"`,
        'Target="https://example.test/slide2.xml" TargetMode="External"',
      ),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_RELATIONSHIP_EXTERNAL', /external/);
    assert.equal(calls.file.includes('https://example.test/slide2.xml'), false);
  }

  {
    const { parser, calls } = parserFor({
      ...baseParts(),
      [SLIDE2_RELS]: SLIDE2_RELS_XML.replace(
        'Target="../slideLayouts/slideLayout1.xml"',
        'Target="https://example.test/layout.xml" TargetMode="External"',
      ),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_RELATIONSHIP_EXTERNAL', /external/);
    assert.equal(calls.file.includes('https://example.test/layout.xml'), false);
  }

  for (const target of [
    '../secret.xml',
    'slides/../../secret.xml',
    '/etc/passwd',
    'word/document.xml',
    'slides/slide0.xml',
    'slides/slide01.xml',
    'slides//slide2.xml',
    'slides/./slide2.xml',
    'slides/',
    '\\\\server\\share\\slide2.xml',
    'slides/%2e%2e/slide2.xml',
  ]) {
    const { parser, calls } = parserFor({
      ...baseParts(),
      [RELS_PART]: PRESENTATION_RELS_XML.replace('Target="slides/slide2.xml"', `Target="${target}"`),
    });
    await expectCode(
      parser.parse({ bytes: ZIP_BYTES }),
      'PPTX_SLIDE_PATH_INVALID',
      /unsafe|outside|slideN|traversal|malformed/,
    );
    assert.equal(calls.file.includes(target), false);
  }

  {
    const { parser } = parserFor({
      ...baseParts(),
      [SLIDE2_RELS]: SLIDE2_RELS_XML.replace(
        'Target="../media/image1.png"',
        'Target="../../etc/passwd"',
      ),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_SLIDE_RELS_INVALID', /outside/);
  }

  {
    const { parser } = parserFor({
      ...baseParts(),
      [SLIDE2_RELS]: SLIDE2_RELS_XML.replace(
        'Target="../media/image1.png"',
        'Target="../secret.xml"',
      ),
    });
    await expectCode(
      parser.parse({ bytes: ZIP_BYTES }),
      'PPTX_SLIDE_RELS_INVALID',
      /supported slide resources/,
    );
  }
});

test('pptx ignores external hyperlinks without reading their targets and still extracts blocks', async () => {
  const presentationRels = PRESENTATION_RELS_XML.replace(
    '</Relationships>',
    `  <Relationship Id="rIdExternalLinkPresentation" Type="${HYPERLINK_REL}" Target="${EXTERNAL_URL}" TargetMode="External"/>\n</Relationships>`,
  );
  const slide2Rels = SLIDE2_RELS_XML.replace(
    '</Relationships>',
    `  <Relationship Id="rIdExternalLinkSlide" Type="${HYPERLINK_REL}" Target="${EXTERNAL_URL}" TargetMode="External"/>\n</Relationships>`,
  );
  const { parser, calls } = parserFor({
    ...baseParts(),
    [RELS_PART]: presentationRels,
    [SLIDE2_RELS]: slide2Rels,
  });

  const result = await parser.parse({ bytes: ZIP_BYTES });

  assert.equal(result.diagnostics.externalLinksIgnored, 2);
  assert.equal(result.diagnostics.needsReview, true);
  assert.equal(result.diagnostics.textFound, true);
  assert.deepEqual(
    result.blocks.map((block) => block.text),
    EXPECTED_BLOCKS.map((block) => block.text),
  );
  assert.equal(JSON.stringify(result).includes(EXTERNAL_URL), false);
  assert.equal(JSON.stringify(result).includes('private-deck-link-7f3a'), false);
  assert.equal(JSON.stringify(result.diagnostics).includes('http'), false);
  assert.equal(calls.file.includes(EXTERNAL_URL), false);
  assert.equal(calls.async.some((call) => call.name === EXTERNAL_URL), false);
});

test('pptx rejects external image, OLE, package, and unknown relationships without leaking URLs', async () => {
  const cases = [
    { label: 'presentation image', part: RELS_PART, type: IMAGE_REL },
    { label: 'slide OLE object', part: SLIDE2_RELS, type: OLE_REL },
    { label: 'slide package', part: SLIDE2_RELS, type: PACKAGE_REL },
    { label: 'slide unknown', part: SLIDE2_RELS, type: UNKNOWN_REL },
  ];

  for (const { part, type } of cases) {
    const source = part === RELS_PART ? PRESENTATION_RELS_XML : SLIDE2_RELS_XML;
    const rels = source.replace(
      '</Relationships>',
      `  <Relationship Id="rIdExternalDanger" Type="${type}" Target="${EXTERNAL_URL}" TargetMode="External"/>\n</Relationships>`,
    );
    const { parser, calls } = parserFor({ ...baseParts(), [part]: rels });

    await assert.rejects(parser.parse({ bytes: ZIP_BYTES }), (error) => {
      assert.equal(error.code, 'PPTX_RELATIONSHIP_EXTERNAL');
      assert.match(error.message, /external relationship/);
      assert.equal(error.message.includes(EXTERNAL_URL), false);
      assert.equal(error.message.includes('private-deck-link-7f3a'), false);
      assert.equal(error.message.includes('SECRET_URL_TOKEN'), false);
      assert.equal(error.message.includes('schemas.example.test'), false);
      return true;
    });
    assert.equal(calls.file.includes(EXTERNAL_URL), false);
    assert.equal(calls.async.some((call) => call.name === EXTERNAL_URL), false);
  }
});

test('external hyperlinks are counted in committed diagnostics and never reach artifact JSON or FTS', async () => {
  const fixture = createFixture();
  const { store, root } = fixture;
  try {
    const fake = createFakeZip({
      ...baseParts(),
      [RELS_PART]: PRESENTATION_RELS_XML.replace(
        '</Relationships>',
        `  <Relationship Id="rIdExternalLinkPresentation" Type="${HYPERLINK_REL}" Target="${EXTERNAL_URL}" TargetMode="External"/>\n</Relationships>`,
      ),
      [SLIDE2_RELS]: SLIDE2_RELS_XML.replace(
        '</Relationships>',
        `  <Relationship Id="rIdExternalLinkSlide" Type="${HYPERLINK_REL}" Target="${EXTERNAL_URL}" TargetMode="External"/>\n</Relationships>`,
      ),
    });
    store.registerParser(createPptxTextParser({
      zip: fake.zip,
      name: 'synthetic-pptx',
      version: '2',
    }));

    const received = store.receiveBytes({
      bytes: ZIP_BYTES,
      originalName: 'synthetic-links.pptx',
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

    assert.equal(outcome.status, 'committed');
    assert.equal(outcome.blockCount, 10);
    assert.equal(store.search('合成演示', { ownerScope: 'lab' }).length, 1);
    assert.deepEqual(store.search('private-deck-link-7f3a'), []);

    const artifactText = readFileSync(
      join(root, 'objects', 'artifacts', received.documentId, 'normalized-v1.json'),
      'utf8',
    );
    assert.equal(artifactText.includes(EXTERNAL_URL), false);
    assert.equal(artifactText.includes('private-deck-link-7f3a'), false);
    assert.equal(artifactText.includes('SECRET_URL_TOKEN'), false);

    const artifact = JSON.parse(artifactText);
    assert.equal(artifact.diagnostics.externalLinksIgnored, 2);
    assert.equal(artifact.diagnostics.needsReview, true);
    assert.equal(artifact.blocks.length, 10);
    assert.equal(JSON.stringify(artifact.diagnostics).includes('http'), false);
  } finally {
    dispose(fixture);
  }
});

test('missing presentation, relationships, slides, and unknown relationships fail diagnostically', async () => {
  {
    const { parser } = parserFor(partsWithout(PRESENTATION_PART));
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_PRESENTATION_MISSING', /presentation\.xml/);
  }
  {
    const { parser } = parserFor(partsWithout(RELS_PART));
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_PRESENTATION_RELS_MISSING', /presentation\.xml\.rels/);
  }
  {
    const { parser } = parserFor(partsWithout(SLIDE5_PART));
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_SLIDE_MISSING', /slide5\.xml/);
  }
  {
    const { parser } = parserFor({
      ...baseParts(),
      [PRESENTATION_PART]: PRESENTATION_XML.replace('r:id="rId5"', 'r:id="rIdMissing"'),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_RELATIONSHIP_MISSING', /missing presentation relationship/);
  }
  {
    const { parser } = parserFor({
      ...baseParts(),
      [RELS_PART]: PRESENTATION_RELS_XML.replace(
        `Type="${SLIDE_REL}" Target="slides/slide2.xml"`,
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slides/slide2.xml"',
      ),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_RELATIONSHIP_UNSUPPORTED', /slide relationship/);
  }
  {
    const { parser } = parserFor({
      ...baseParts(),
      [RELS_PART]: PRESENTATION_RELS_XML.replace('Id="rId5"', 'Id="rId2"'),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_PRESENTATION_RELS_INVALID', /duplicate relationship/);
  }
  {
    const { parser } = parserFor({
      ...baseParts(),
      [PRESENTATION_PART]: PRESENTATION_XML.replace(/<p:sldIdLst>[\s\S]*?<\/p:sldIdLst>/, ''),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_PRESENTATION_INVALID', /sldIdLst/);
  }
  {
    const { parser } = parserFor({
      ...baseParts(),
      [SLIDE2_PART]: '<p:sld/>',
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_SLIDE_INVALID', /cSld/);
  }
});

test('pptx parser rejects duplicate, descending, and out-of-range slide numbers', async () => {
  {
    const { parser } = parserFor({
      ...baseParts(),
      [RELS_PART]: PRESENTATION_RELS_XML.replace('Target="/ppt/slides/slide5.xml"', 'Target="slides/slide2.xml"'),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_SLIDE_DUPLICATE', /same slide part/);
  }

  {
    const { parser } = parserFor({
      ...baseParts(),
      [RELS_PART]: PRESENTATION_RELS_XML
        .replace('Target="slides/slide2.xml"', 'Target="slides/slide5.xml"')
        .replace('Target="/ppt/slides/slide5.xml"', 'Target="slides/slide2.xml"'),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_SLIDE_ORDER_INVALID', /strictly increasing/);
  }

  {
    const { parser, calls } = parserFor({
      ...baseParts(),
      [RELS_PART]: PRESENTATION_RELS_XML.replace('Target="slides/slide2.xml"', 'Target="slides/slide10001.xml"'),
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_SLIDE_NUMBER_INVALID', /outside 1\.\.10000/);
    assert.equal(calls.file.includes('ppt/slides/slide10001.xml'), false);
  }
});

test('pptx parser fails closed on malformed XML, oversized parts, bad bytes, and archive failures', async () => {
  {
    const { parser } = parserFor({
      ...baseParts(),
      [SLIDE2_PART]: '<p:sld><p:cSld><p:spTree><p:sp><a:p><a:t>SECRET_SOURCE_TEXT',
    });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_XML_INVALID', /unclosed|mismatched/);
  }

  {
    const { parser } = parserFor(baseParts(), { parser: { maxPartBytes: 64 } });
    await expectCode(parser.parse({ bytes: ZIP_BYTES }), 'PPTX_PART_TOO_LARGE', /maxPartBytes/);
  }

  assert.throws(() => createPptxTextParser(), /JSZip-like zip with loadAsync/);
  assert.throws(() => createPptxTextParser({ zip: {} }), /loadAsync/);
  assert.throws(
    () => createPptxTextParser({ zip: createFakeZip().zip, maxPartBytes: 0 }),
    /maxPartBytes/,
  );

  const badBytes = createPptxTextParser({ zip: createFakeZip().zip });
  await assert.rejects(badBytes.parse({ bytes: 'not bytes' }), /Buffer or Uint8Array/);

  const unreadable = parserFor(baseParts(), { loadError: new Error('synthetic zip failure') });
  await expectCode(unreadable.parser.parse({ bytes: ZIP_BYTES }), 'PPTX_ARCHIVE_INVALID', /ZIP container/);

  const badType = parserFor({
    ...baseParts(),
    [SLIDE2_PART]: Buffer.from(SLIDE2_XML),
  });
  await expectCode(badType.parser.parse({ bytes: ZIP_BYTES }), 'PPTX_PART_NOT_TEXT', /not text/);

  const active = createPptxTextParser({ zip: createFakeZip().zip });
  await expectCode(active.parse({ bytes: ZIP_BYTES, fileName: 'macro.pptm' }), 'PPTX_ACTIVE_CONTENT', /macro/);
  await expectCode(
    active.parse({ bytes: ZIP_BYTES, fileName: 'macro.pptx', mime: POTM_MIME }),
    'PPTX_ACTIVE_CONTENT',
    /macro/,
  );
});

test('PPTX bytes route through MIME detection and parse async to committed FTS without enrichment', async () => {
  const fixture = createFixture();
  const { store, root } = fixture;
  try {
    let enricherCalls = 0;
    const fake = createFakeZip();
    store.registerParser(createPptxTextParser({
      zip: fake.zip,
      name: 'synthetic-pptx',
      version: '2',
    }));

    assert.equal(PPTX_MIME, 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
    assert.equal(detectMime(ZIP_BYTES, 'synthetic.pptx'), PPTX_MIME);
    assert.equal(detectMime(ZIP_BYTES, 'UPPER.PPTX'), PPTX_MIME);
    assert.equal(detectMime(ZIP_BYTES, 'synthetic.pptm'), 'application/zip');
    assert.equal(detectMime(ZIP_BYTES, 'synthetic.potm'), 'application/zip');
    assert.equal(extensionMime('synthetic.pptm'), PPTM_MIME);
    assert.equal(extensionMime('synthetic.potm'), POTM_MIME);

    assert.deepEqual(
      store.receiveBytes({ bytes: ZIP_BYTES, originalName: 'macro.pptm' }),
      { status: 'rejected', reason: 'ACTIVE_CONTENT_UNSUPPORTED', documentId: null },
    );
    assert.deepEqual(
      store.receiveBytes({ bytes: ZIP_BYTES, originalName: 'template.potm' }),
      { status: 'rejected', reason: 'ACTIVE_CONTENT_UNSUPPORTED', documentId: null },
    );

    const received = store.receiveBytes({
      bytes: ZIP_BYTES,
      originalName: 'synthetic.pptx',
      ownerScope: 'lab',
      sensitivity: 1,
    });
    assert.equal(received.status, 'received');
    assert.equal(received.deduped, false);
    const document = store.getDocument(received.documentId);
    assert.equal(document.status, 'received');
    assert.equal(document.mime, PPTX_MIME);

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
            throw new Error('enricher must not be called by the PPTX parse path');
          },
        }),
      },
    });
    const outcome = await runner.runOnce();

    assert.equal(outcome.status, 'committed');
    assert.equal(outcome.documentId, received.documentId);
    assert.equal(outcome.blockCount, 10);
    assert.ok(outcome.chunkCount >= 1);
    assert.equal(store.getJob(job.id).status, 'succeeded');
    assert.equal(store.getDocument(received.documentId).status, 'committed');
    assert.equal(store.getDocument(received.documentId).parser_profile, 'synthetic-pptx@2');

    const hits = store.search('合成演示', { ownerScope: 'lab' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].document_id, received.documentId);
    assert.equal(hits[0].locator.blocks.length, 10);
    assert.deepEqual(hits[0].locator.blocks[0], {
      part: SLIDE2_PART,
      slide: 2,
      slideIndex: 1,
      shape: 1,
      paragraph: 1,
    });
    assert.deepEqual(
      hits[0].locator.blocks.find((block) => block.table === 1 && block.row === 2),
      {
        part: SLIDE2_PART,
        slide: 2,
        slideIndex: 1,
        table: 1,
        row: 2,
        cells: [1, 2],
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
    assert.equal(artifact.parserName, 'synthetic-pptx');
    assert.equal(artifact.parserVersion, '2');
    assert.equal(artifact.blocks.length, 10);
    assert.deepEqual(artifact.blocks.map((block) => block.locator.slide), [2, 2, 2, 2, 2, 2, 5, 5, 5, 9]);
    assert.deepEqual(artifact.blocks.map((block) => block.locator.slideIndex), [1, 1, 1, 1, 1, 1, 2, 2, 2, 3]);
    assert.deepEqual(artifact.blocks.map((block) => block.blockType), [
      'slide', 'text', 'text', 'text', 'table', 'table',
      'slide', 'text', 'text', 'text',
    ]);
  } finally {
    dispose(fixture);
  }
});

test('PPTX parse failures leave the document received and expose no XML source text', async () => {
  const fixture = createFixture();
  const { store } = fixture;
  try {
    const fake = createFakeZip({
      ...baseParts(),
      [SLIDE2_PART]: '<p:sld><p:cSld><p:spTree><p:sp><a:p><a:t>SECRET_SOURCE_TEXT',
    });
    store.registerParser(createPptxTextParser({ zip: fake.zip }));

    const received = store.receiveBytes({
      bytes: ZIP_BYTES,
      originalName: 'broken.pptx',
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
