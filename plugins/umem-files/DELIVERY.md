# umem-files 交付说明（P0）

本文是 `plugins/umem-files` 的本地交付与验收说明，不替代 [`README.md`](README.md)。
所有示例只使用合成文本，不包含真实敏感文件，也不连接真实的 Qwen/OCR 服务。

## 1. 交付范围与非目标

交付范围：

- 独立的本地文件接入包，自带 SQLite/FTS5 数据库与内容寻址对象目录，不修改 umem
  核心数据库。
- `receive`/`ingest` → `parse` → 可选 `enrich` → FTS/知识查询 → `purge` 的确定性 P0
  路径；同步 `ingestText`/`ingestFile` 与手动 job runner 两种用法并存。
- UTF-8 文本默认解析；PDF.js、DOCX、XLSX、PPTX、OCR 均通过调用方注入/注册的解析器
  接入。
- 原始对象、artifact JSON、`file_block`/`file_chunk`、FTS、每 chunk 的
  `file_knowledge_*` 投影，以及显式 purge 与脱敏审计。
- 本地人工/配置维护的 ownerScope 隔离同义词、别名、缩写和术语变体索引；扩展只在
  查询时读取，不把词条写入原文、chunk 或 FTS，并记录脱敏的注册/替换/删除审计。
- 零第三方运行时依赖；ESM 包入口与本地测试/verify 脚本。
- PDF.js 适配器带页数、单页文本、累计文本和 block 上限，超限 fail-closed；DOCX 适配器
  带解压后 `word/document.xml` 的 `maxPartBytes`（默认 8 MiB）上限。
- 可选 `FileStore({ requireOwnerScope: true })`：search 与知识列表/查询必须显式
  `ownerScope`；默认关闭以保持兼容。
- 团队共享优先使用 `createTeamFilePlugin()`；它固定启用 `requireOwnerScope`，避免
  调用方忘记给查询绑定租户范围。该范围仍是应用层隔离，不能替代 HTTP 鉴权。

运行前提：

- **Node.js >= 22.5.0**（`node:sqlite` 从 22.5 开始提供；验收环境为 Node 24）。
- 运行时 SQLite 必须支持 FTS5 `contentless_delete` 和 `contentless_unindexed`；基线为
  **SQLite >= 3.47**。`FileStore.init()` 用临时虚拟表探测这两个实际特性，旧版本或缺少
  特性时直接报错，而不是等到 schema 执行时失败。验收环境 Node 24.20.0 / SQLite 3.53.4
  已通过。

非目标：

- 不内置真实 OCR 引擎，不自动启用 OCR，不把扫描 PDF 自动路由到 OCR。
- 不做跨文档实体消解/实体合并、冲突解决、claim 图遍历或知识图谱推理。
- 不提供 vector/embedding 语义检索；检索仍是 FTS5。同义词扩展是确定性的本地词条
  查表，不等价于 embedding，也不会由模型自动生成。
- 不提供默认加密、SQLite 密钥管理或密钥轮换；对象/artifact/数据库默认是明文。
- 不提供权限认证、后台调度器、自动重试循环或多进程 fencing。

## 2. 推荐本地部署目录布局

推荐把“代码/包”和“运行数据”分开，并由同一个受限 OS 账号运行：

```text
<deploy-root>/
  app/
    umem-files/                  # 本包源码，或 npm pack 后的本地交付包
  state/
    umem-files.db                # dbPath
    umem-files.db-wal
    umem-files.db-shm
    umem-files-objects/          # storageRoot
      objects/<aa>/<bb>/<sha256>
      artifacts/<documentId>/<kind>-v<version>.json
  backups/
  fixtures/synthetic/            # 仅合成样本
```

约定：

- `dbPath` 和 `storageRoot` 必须成对备份、成对迁移；`file_object` 行引用
  `storageRoot` 下的对象文件，只复制其中一半会得到不完整的文档。
- 数据库和运行数据放在仅服务账号可读写的目录（POSIX 可用 `0700`，Windows 用 ACL），
  不要放进 Web 根目录或共享目录。
- 需要静态加密时使用 OS/卷级加密或受控的加密文件系统；本包不会加密这些路径。
- `purge` 是逻辑硬删除，不是安全擦除。WAL、备份、文件系统快照和 `storageRoot` 之外的
  副本要由部署方单独清理或轮换。
- 对象/artifact 文本会重复出现在多个位置（见包 README 的 “Storage layout and derived
  copies”），容量和备份规划要按完整副本估算。

## 3. 最小示例：receive → parse → enrich → query → purge

在包目录下用新的临时状态路径运行下面的 ESM 脚本（`synthetic-smoke.mjs`）。它只使用
合成文本和一个进程内假 enricher，不访问网络，也不调用真实 Qwen/OCR。

```js
import { createFilePlugin, createJobRunner } from './src/index.js';

const files = createFilePlugin({
  dbPath: './state/delivery-smoke.db',
  storageRoot: './state/delivery-smoke-objects',
});

try {
  // 1) receive：只落原始字节，状态为 received。
  const source = '合成策略：Alice 负责库存盘点。\n本文仅用于交付烟测。';
  const received = files.receiveBytes({
    bytes: Buffer.from(source, 'utf8'),
    originalName: 'synthetic-policy.txt',
    ownerScope: 'delivery-smoke',
    sensitivity: 3,
  });
  if (received.status !== 'received') throw new Error(`receive failed: ${received.status}`);

  // 2) parse：默认 UTF-8 文本解析器，经手动 job runner 提交。
  files.enqueueJob(received.documentId, 'parse', `parse:${received.documentId}`);
  const parseRunner = createJobRunner({
    store: files.store,
    handlers: { parse: files.createParseHandler() },
  });
  const parsed = await parseRunner.runOnce();
  if (parsed?.status !== 'committed') throw new Error('parse did not commit');

  // 3) enrich：调用方注入离线假 enricher；evidence 必须是 chunk 的精确子串。
  const syntheticEnricher = async () => ({
    summary: '合成摘要：库存责任。',
    tags: ['synthetic', 'inventory'],
    facts: [{
      text: 'Alice 负责库存盘点',
      evidence: 'Alice 负责库存盘点',
      confidence: 0.9,
    }],
  });
  files.enqueueJob(received.documentId, 'enrich', `enrich:${received.documentId}`);
  const enrichRunner = createJobRunner({
    store: files.store,
    handlers: { enrich: files.createEnrichHandler({ enricher: syntheticEnricher }) },
  });
  const enriched = await enrichRunner.runOnce();

  // 4) query：FTS 检索 + 知识投影查询。
  const hits = files.search('库存', { ownerScope: 'delivery-smoke', maxSensitivity: 3 });
  if (hits.length === 0) throw new Error('synthetic search returned no hits');
  const claims = files.listKnowledgeClaims(received.documentId, { status: 'active' });
  const chunkKnowledge = files.getChunkKnowledge(hits[0].id);

  // 5) purge：显式硬删除文档及其派生产物；重复调用会抛 DOCUMENT_NOT_FOUND。
  const purged = files.purgeDocument(received.documentId, {
    actor: 'delivery-smoke',
    reason: 'synthetic cleanup',
  });

  console.log(JSON.stringify({
    parsed,
    enriched,
    hits: hits.length,
    claims: claims.length,
    summary: chunkKnowledge.summaryText,
    purged: purged.status,
  }, null, 2));
} finally {
  files.close();
}
```

运行：

```powershell
node synthetic-smoke.mjs
```

预期看到 `parsed.status = "committed"`、`enriched.processed = 1`、至少 1 条检索命中、
1 条 claim，以及 `purged = "purged"`。示例假定 `state/` 为空；复用同一目录前请删除
`state/delivery-smoke*`，否则相同字节可能命中去重。示例目录用完后删除；不要把它指向
真实资料目录。

### 本地同义词/别名扩展

同义词配置是本地人工或配置数据，不联网、不调用 Qwen/OCR，也不自动生成。每个词条
属于 `(ownerScope, groupId)`，保存原始词、NFC/大小写归一化词、语言、领域、权重、状态、
版本和时间；同一 `groupId` 可以在不同 ownerScope 下独立存在。最小用法：

```js
files.registerSynonymGroup({
  groupId: 'education-projects',
  ownerScope: 'delivery-smoke',
  language: 'zh',
  domain: 'education',
  terms: [
    { term: '大学生创新项目', weight: 1 },
    { term: '大创项目', weight: 0.7 },
    { term: '创新创业项目', weight: 0.5 },
  ],
});

const expansion = files.expandSynonyms('大学生创新项目', {
  ownerScope: 'delivery-smoke',
  domain: 'education',
  maxSynonymGroups: 20,
  maxSynonymTerms: 50,
});
const hits = files.search('大学生创新项目', {
  ownerScope: 'delivery-smoke',
  expandSynonyms: true,
  domain: 'education',
});
```

`registerSynonymGroup` 会替换同一 scope/group 的全部词条并递增版本；也可使用
`upsertSynonymGroup`/`replaceSynonymGroup`。`deleteSynonymGroup`、`getSynonymGroup`、
`listSynonymGroups` 和 `expandQuery` 用于管理与检查。原始查询权重最高，同义词按配置
权重降低；扩展结果去重并带有 `match_source`、`match_sources`、`matched_terms` 和
`synonym_weight`。默认最多 20 组、50 个同义词，硬上限为 100 组、200 个词。未传
`ownerScope` 时只使用共享 `default` 词表；`requireOwnerScope: true` 下管理、扩展和
搜索都必须显式传入 ownerScope。

词条拒绝空值、控制字符、脚本样式内容、外部 URL、FTS 保留字符和超过 256 字符的值。
查询会被本地 token 化并逐项引用后再交给 FTS5，因此引号、冒号、括号、URL 和脚本样式
查询不会被当作 FTS 操作符。注册、替换、删除只在 `file_audit` 写入不含原始词和文档内容
的脱敏计数；purge 文档不会删除独立的同义词配置，但会删除文档本身的搜索命中。
这仍然是 FTS5 词法召回，不是 vector/embedding 检索。

## 4. 测试命令与验收标准

从仓库根目录顺序执行：

```powershell
npm --prefix plugins/umem-files test
npm test
npm run verify
node --check plugins/umem-files/src/index.js
npm pack ./plugins/umem-files --dry-run
git diff --check
```

对 `plugins/umem-files/src/**/*.js` 的每个文件也应执行 `node --check`（逐文件循环），
验证入口之外的文件同样没有语法错误。

验收标准（当前环境）：

- 环境：Node **24.20.0**，SQLite **3.53.4**；Node 最低要求 22.5.0，SQLite 最低要求 3.47。
- 插件测试：退出码 0，`20/20 plugin test files passed`（包含本地同义词扩展测试）。
- 根测试：退出码 0，`15/15 个测试文件通过（业务 13，meta 2）`；根测试不会执行真实
  LLM 探针。
- 根目录 `npm run verify`：退出码 0（根测试 + 插件 verify）。
- `node --check`：所有插件 JS 文件退出码 0，无语法错误。
- `npm pack ./plugins/umem-files --dry-run`：退出码 0，只包含 `src`、`test`、README 和
  DELIVERY 等预期文件。
- `git diff --check`：无输出、退出码 0（无空白错误）。新增但尚未纳入 Git 的
  `plugins/umem-files/` 文件不在该命令范围内，交付前仍需单独检查尾随空白（或先将文件
  加入索引后再运行 `git diff --cached --check`）。
- 测试只使用合成文本、进程内假 enricher、假 OCR/rasterizer 和假 PDF.js/JSZip；测试通过
  不代表已运行真实 Qwen/OCR。
- `umem-host.test.js` 会启动 umem HTTP 服务，验证健康检查、独立文件库的解析/FTS、
  文件库重开后的持久性和 purge；它验证稳定共存，不代表 umem 已提供 `/api/files` 端点。

可选地运行包内 verify（等价于插件测试 + 入口语法检查）：

```powershell
npm --prefix plugins/umem-files run verify
```

## 5. 真实 Qwen/OCR 接入前置条件与敏感资料注意事项

### Qwen

- 只有显式调用 `createQwenEnricher` 并注入 `createEnrichHandler` 才会发起请求；
  默认路径不联网、不读 key、不创建模型客户端。
- endpoint 必须解析为 loopback 或私有网段（`isLocalEndpoint`），公网 endpoint 会被拒绝。
- 先用合成文本和本地假 `fetchImpl` 验证证据校验/失败路径，再对真实本地模型做受控烟测；
  不要在验收脚本中写入真实 endpoint 凭据。
- 模型输出视为不可信数据；只有 evidence 为 chunk 精确子串的结果才会入库，失败标记为
  `ENRICH_FAILED`。`maxInputChars` 限制单次输入，仍应避免把整库内容发给模型。
- API key 通过环境/密钥管理注入，不写入源码、日志或审计；确认本地推理服务自身的日志和
  保留策略。
- 仓库的 `src/extract/_real_llm_test.mjs` 是外部模型探针，不属于本包的默认测试，也不要
  把它加入交付验收命令。

### OCR

- 需要部署方自行提供本地 OCR 引擎和（非图像输入的）`rasterize` 渲染器，并显式注册
  `createOcrTextParser`；插件不安装、不发现、不下载引擎。
- 普通 PDF/扫描 PDF 不会自动走 OCR；显式把 `.pdf` 映射到 OCR 会替换文本 PDF 解析器，
  需要单独验证。
- 使用 `maxPages`、`maxPageTextChars`、`maxTextChars`、`maxInputBytes` 限制资源；OCR
  引擎/渲染器的临时图片目录、缓存和异常日志也属于敏感面，应限制权限并及时清理。
- 先用合成图片/合成页面验证，再接入真实扫描件；失败路径不应把页面文本、base64 或
  原始字节写入持久错误详情。

### 敏感资料

- 仓库、fixtures、日志、测试和模型探针中只放合成样本；真实文件不要提交到 Git。
- 原始对象、artifact JSON、`file_block`/`file_chunk`、知识投影和 FTS token 流都可能
  含有原文或原文片段；备份、快照、WAL 和临时目录都按敏感数据处理。
- 使用专用 OS 账号、最小权限目录和（需要时）全盘/卷加密；`purge` 之后还要按部署策略
  处理备份、WAL 和副本。
- 送 Qwen 的 chunk 文本、送 OCR 的页面图片、解析器和模型服务的日志都可能离开本进程；
  接入前明确数据保留、访问控制和删除责任。

### 资源上限与多租户

- PDF.js：`createPdfJsTextParser` 默认 `maxPages: 2000`、`maxPageTextChars: 1000000`、
  `maxTextChars: 20000000`、`maxBlocks: 200000`。超限错误码为
  `PDF_PAGE_LIMIT_EXCEEDED`、`PDF_PAGE_TEXT_LIMIT_EXCEEDED`、`PDF_TEXT_LIMIT_EXCEEDED`、
  `PDF_BLOCK_LIMIT_EXCEEDED`；解析不会返回 partial blocks，cleanup/destroy 仍会执行。
- DOCX：`maxPartBytes` 默认 8 MiB，检查的是解压后的 `word/document.xml` UTF-8 字节数，
  超限错误码 `DOCX_PART_TOO_LARGE`。这不是压缩炸弹防御：JSZip 解压本身仍可能占用大量
  内存/CPU，必须配合部署侧进程内存上限、超时和 sandbox/容器隔离。
- 多租户：默认 `requireOwnerScope: false` 保持旧调用兼容。多租户部署应使用
  `new FileStore({ requireOwnerScope: true })`，并为每次 `search`/知识查询传入匹配的
  `ownerScope`；缺失抛 `OWNER_SCOPE_REQUIRED`，跨 owner 按 `DOCUMENT_NOT_FOUND` 处理。
  `receive`/`ingest` 仍可使用 `default`，但多租户应用必须显式绑定 owner，不能依赖默认值。
