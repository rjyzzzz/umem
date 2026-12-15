# umem · 统一记忆库

[English](README.en.md) · [运行示例](examples/recall.mjs) · [MIT](LICENSE)

使用 Node.js 24，在仓库根目录运行 `node examples/recall.mjs`。示例在内存中写入两条虚构记录，验证访客只能看到碰面地点，所有者还能看到私人提醒。无需安装依赖或配置模型。

给对话 AI 用的三套能力：**长期记忆**（记得住人）、**知识注入**（只在需要时告诉它设定）、**关系温度**（知道什么时候该推进）。

不是又一个 RAG 封装。核心判断是：长期记忆要解决的不是"记得多"，而是三个决策——**记什么、此刻该想起什么、什么时候该忘**。

---

## 独立文件插件

`plugins/umem-files` 是独立的本地文件接入模块：它使用自己的 SQLite/FTS5 数据库和内容寻址对象目录，不直接修改 `umem.db`。P0 支持 UTF-8 文本接入、确定性分块、中文 bigram 检索、幂等导入和本地 Qwen 适配器；PDF（可注入 PDF.js）、DOCX、XLSX 和 PPTX 通过注册解析器接入。已通过证据校验的 enrichment 会在同一事务中投影为 `file_knowledge_summary` / `file_knowledge_claim` / `file_knowledge_tag` 以及可选的 `file_knowledge_entity` / `file_knowledge_relation`，可用 `listKnowledgeClaims`、`listKnowledgeTags`、`listKnowledgeEntities`、`listKnowledgeRelations`、`getChunkKnowledge` 按文档或 chunk 查询。`umem-files` 还支持本地人工维护的 ownerScope 隔离同义词/别名/缩写/术语变体，在显式 `expandSynonyms` 时按权重扩展 FTS 查询；词条不写入原文、chunk 或 FTS，也不由模型自动生成。存储并非“原文只在 chunk/FTS”：原始字节保存在不可变 SHA-256 对象（`file_object` + `objects/<aa>/<bb>/<sha256>`）；解析后 `file_artifact` 与 `artifacts/<documentId>/<kind>-v<version>.json` 保存含 block/chunk 全文、locator 和诊断的版本快照；`file_block`、`file_chunk` 再保存规范化文本；`file_chunk_fts` 是 contentless 索引，只含 JS 生成的 Latin 词 + 中文 bigram token 流，不是可读原文；`file_knowledge_*` 是 chunk enrichment 的派生副本，不是独立事实源。原文/派生文本可能同时存在于原始对象、artifact、block、chunk、知识证据和 FTS token 流中。P0 尚未实现跨文档实体合并/实体消解、冲突解决、vector/embedding 层和真实 OCR 引擎，也没有默认加密或 SQLite 密钥管理（`file_object.encrypted`/`key_id` 仅为预留列，P0 始终写入明文）。OCR 提供可注入的本地解析边界（`createOcrTextParser`）：P0 不内置 Tesseract/PaddleOCR/Qwen-VL 等引擎、不联网、不上传外部服务，也不默认把普通 PDF/扫描 PDF 自动路由到 OCR；只有调用方显式注入 `ocr`（以及非图像输入所需的 `rasterize`）并注册解析器后才启用。生命周期提供 `purgeDocument(documentId, { actor?, reason? })` 与 `purgeExpiredDocuments({ now?, actor?, limit? })`：硬删除文档的派生产物、chunk、知识投影和文档行，原始 SHA 对象仅在无其他文档引用时删除；过期批量清理只选择 `retention_until <= now` 且状态非 `deleted` 的文档，`retention_until` 为 NULL 的文档不会被自动清理；每次 purge 保留脱敏审计（对象 sha256、原因、actor、大小/类型和计数，不含原文或文件名）。purge 不可逆，批量清理由调用方自行调度，执行前必须先备份数据库与对象目录。XLSX 适配器只读取工作簿、关系、工作表与共享字符串，不执行公式，并拒绝宏扩展、外部关系、DOCTYPE/ENTITY 和路径穿越。PPTX 适配器按 `presentation.xml` 的幻灯片顺序和内部关系读取标题、文本框与简单表格；外部超链接会被安全忽略，仅在 `diagnostics.externalLinksIgnored`/`needsReview` 中计数和标记（不读取目标、不联网），外部图片、对象、OLE、嵌入文件和未知危险关系仍 fail-closed，并拒绝危险 OOXML 元素、路径穿越和 DOCTYPE/ENTITY；PPTX P0 不保证复杂布局的视觉阅读顺序，不解析图表、SmartArt、媒体、备注、动画或嵌入对象，也不支持 PPTM/POTM。

运行前提与资源边界：

- **Node.js >= 22.5.0**（`node:sqlite` 的最低版本；验收环境为 Node 24）。
- 独立文件插件的 schema 使用 FTS5 `contentless_delete` 与 `contentless_unindexed`，
  因此要求运行时 **SQLite >= 3.47**；`FileStore.init()` 会探测这两个实际特性。核心
  `umem` 库仍按自己的 `>= 3.43 + contentless_delete` 基线自检。
- PDF.js 适配器默认限制 2000 页、单页 100 万字符、累计 2000 万字符、20 万 blocks；
  超限以 `PDF_*_LIMIT_EXCEEDED` fail-closed，不返回部分结果，并仍执行 cleanup/destroy。
- DOCX 适配器默认限制解压后的 `word/document.xml` 为 8 MiB（`maxPartBytes`），超限抛
  `DOCX_PART_TOO_LARGE`。这是解压后 part 限制，不替代部署侧的进程内存/超时配额。
- 多租户部署应使用 `FileStore({ requireOwnerScope: true })`：`search` 和知识查询必须
  显式传入匹配的 `ownerScope`，缺失抛 `OWNER_SCOPE_REQUIRED`；`receive`/`ingest` 的
  `default` 仍保留，但多租户必须显式绑定。默认关闭以保持旧调用兼容。

```powershell
npm run test:files
```

详见 [`plugins/umem-files/README.md`](plugins/umem-files/README.md) 与交付验收说明
[`plugins/umem-files/DELIVERY.md`](plugins/umem-files/DELIVERY.md)。测试只能使用合成文档，敏感文件不得进入 fixtures 或模型探针。

团队部署按 [`docs/团队部署清单.md`](docs/团队部署清单.md) 执行；它包含多用户令牌、反向代理、
备份、文件插件 ownerScope 和发布前检查要求。

桌面端已拆到独立仓库 `rjyzzzz/umem-desktop`。桌面端负责 Pi SDK、Windows 界面、模型配置
和用户交互；本仓库继续负责 umem 核心服务与 `umem-files`。

---

## 技术底座

**Node.js ≥ 22.5 + 内置 `node:sqlite`，零第三方依赖。** 不用 `npm install`，可完全离线运行。

选 `node:sqlite` 而不是 `better-sqlite3` 是刻意的：一个要在客户现场私有化部署的组件，能少一个原生编译依赖就少一个装不上的理由。

---

## 四个模块 + 一个适配层

| 模块 | 路径 | 入口 | 职责 |
|---|---|---|---|
| `umem` 统一记忆库 | `src/umem` | `UnifiedMemory` / `Store` | 跨会话记忆 + 分级权限 + 好感度 + 世界书 + 审计 + HTTP 服务 + CLI |
| `extract` 印象抽取 | `src/extract` | `extractImpressions` | 用大模型从聊天里抽评价，**每条必须能溯源到原文** |
| `memory` 印象库 | `src/memory` | `ImpressionStore` | 存"别人对你的评价"，按独立来源人数聚类成画像 |
| `collect` 消息采集 | `src/collect` | `createOneBotClient` | **只读**采集消息，落 JSONL，喂给 extract |
| `umem-client` 适配层 | `src/bridge` | `UmemClient` | 桥接侧连接记忆库：身份解析、命令解析、字段兼容 |

依赖方向单向，不循环：

```
collect（采集） → extract（抽取） → memory（印象库）
umem（统一记忆库） ← umem-client（适配层） ← 对话主程序
```

---

## 几个我认为值得看的设计点

### 1. 敏感度 4 级 + ACL 三条规则，绝不 fail-open

| 值 | 名称 | 含义 |
|---|---|---|
| 0 | normal | 群里可以随便说 |
| 1 | private | 只有熟识的人能听 |
| 2 | confidential | 只有主人和本人 |
| 3 | sensitive | 只有主人 |

读取时满足任一条即可：`role === 'owner'` / `author === 自己` / `sensitivity <= access_level`。
角色默认可读等级 `owner→3`、`member→1`、`stranger→0`。

**库里没有的人一律按 `stranger(0)` 处理。** 记忆系统的默认值必须是拒绝，否则一次误配就是把别人的隐私念给一屋子人听。

### 2. 中文检索：FTS5 + JS 侧 bigram

`node:sqlite` 的 FTS5 **不带 trigram 分词器**（用了会静默失效——不报错，只是永远搜不到东西）。所以索引内容是 JS 侧先做 bigram 切分再写进 FTS5 的。

配合 `contentless_delete=1`（不加这个就无法真正删除，只能标记），实现"可搜可删"。

### 3. evidence 逐字溯源

每条印象都带 `evidence`（原文逐字片段）与 `evidence_ref`（出处）。**不许改写、不许润色。**

大模型抽取最容易出的问题不是抽错，是**抽得很好听**——把"他今天不太想说话"写成"他情绪低落需要陪伴"。逐字溯源让这种美化在存储层就存不下来。

### 4. 好感度的夹紧顺序不可交换

```
单次幅度 → 24h 额度 → 角色上限 → 取值区间
```

顺序换了结果就错。平凡人上限 80、管理员 100；`affinity_log` 记录 `before_v / after_v / proposed / applied / cap / capped_by`——**被拒的那部分也要留痕**，否则事后无法解释"为什么只涨了 3 点"。

### 5. 世界书是一次性建全 v2 字段的

`recursive` / `max_recursive_depth` / `exclusive_group` / `cooldown_turns` / `min_activation_score` 字段 v1 就建好了，只实现一部分。**改表比重建便宜的时机，永远是第一次建表的时候。**

但 v1 不假装支持：写入非默认的 v2 字段会被明确拒绝（400 `WORLDBOOK_V2_UNSUPPORTED` 并指出字段名），
不会出现「保存成功但永不生效」。字段清单/默认值/结构化比较集中在
`src/umem/domain/worldbookCapability.js`，校验与拒绝共用同一张表。

`worldbook_book` 不再是空壳：`/api/worldbook/book(s)` 提供 admin-only CRUD，书级
`maxEntries` / `charBudget` 在 resolve 时生效；删书只清空条目的 `book_id`，不销毁条目。

### 6. 记忆正文不可原地修改

`PATCH /api/memory/:id` 只允许改 `sensitivity / evidence / evidenceRef / extra / expiresAt / status`，
改 `kind / subject / text` 一律 400 `MEMORY_IMMUTABLE_FIELD`。正文替换走
`POST /api/memory/replace`：同一事务里新建一条、归档旧行，并在 `extra` 里写
`replaces / replacedBy`，审计 `memory.replace`。两条写路径都经
`src/umem/services/memoryService.js` → `Store` 的事务抽象，不绕过 storage。

---

## 快速开始

```bash
# 需要 Node.js >= 22.5（node:sqlite）
node src/umem/cli.js --help        # 建库 / 迁移 / 人员与权限管理
node src/umem/cli.js serve         # 启动 HTTP 记忆接口
```

服务端路径默认相对当前工作目录：数据库为 `state/umem.db`，主令牌为
`state/umem-token`。部署时可用 `--db` / `--token` 覆盖，或设置 `UMEM_DB` / `UMEM_TOKEN`；
不要依赖开发机上的固定绝对路径。

跑测试（**推荐**用白名单运行器；`node --test` 在部分沙箱会 `spawn EPERM`，且默认发现规则会把真实 LLM 探针也带进来）：

```powershell
npm test                     # = node scripts/run-tests.mjs，只跑 src/**/*.test.js
# 或手动逐个：
Get-ChildItem src -Recurse -Filter *.test.js | ForEach-Object { node $_.FullName }
```

| 测试文件 | 项数 |
|---|---|
| `src/umem/service.test.js` | 26 |
| `src/umem/data-consistency.test.js` | 28 |
| `src/umem/memory-edit.test.js` | 9 |
| `src/umem/server.test.js` | 18 |
| `src/umem/validation.test.js` | 24 |
| `src/umem/worldbook-book.test.js` | 7 |
| `src/memory/index.test.js` | 12 |
| `src/extract/extract.test.js` | 19 |
| `src/extract/owner-time.test.js` | 14 |
| `src/extract/llm-boundary.test.js` | 31 |
| `src/collect/collect.test.js` | 15 |
| `src/collect/onebot-timeout.test.js` | 6 |
| `src/collect/run-config.test.js` | 4 |
| `src/shared/config.test.js` | 2 |

**215 项业务测试 + 2 项 meta 门禁。** `npm run test:meta` 跑架构/分层与 no-egress 门禁。

> `src/extract/_real_llm_test.mjs` 是**真实外部模型探针**（会联网、发送聊天样本、消耗额度），
> 不属于离线回归测试：默认直接跳过（退出码 0），只有显式 `UMEM_REAL_LLM=1` 才执行。
> 常规测试命令（`npm test`）不会包含它。

---

## 规模

| 部分 | 行数 |
|---|---|
| 核心代码（4 模块） | ~6,400 |
| 单元测试 | ~1,700 |
| 适配层 | ~930 |
| 模块契约文档 | ~1,000 |

---

## 部署

### 信任边界

服务只监听 `127.0.0.1`，鉴权用 Bearer token（主令牌首次启动生成，权限 `0600`）。
服务端还设置了请求、请求头和 keep-alive 超时，并在 CLI 收到 SIGINT/SIGTERM 时先关闭
HTTP listener、停止过期清理定时器，再关闭 SQLite。团队共享应放在 VPN/SSH 隧道或带 TLS、
限流和用户认证的反向代理后，不能直接把 3110 端口映射到局域网或公网。
**区分「服务身份」与「用户身份」**：

| 令牌 | 身份 | 说明 |
|---|---|---|
| 主令牌（`umem-token`） | 服务身份 | 可注入任意 `as`（真实说话人），等价于本机可信桥接；只给桥接进程 |
| 管理令牌（`UMEM_ADMIN_TOKEN`，**可选**） | 运维身份 | 人员授权/迁移/审计/世界书写与 book CRUD；普通读写接口也可用 |
| 普通令牌（`UMEM_CLIENT_TOKEN` + `UMEM_CLIENT_AS`，或 `UMEM_CLIENT_TOKENS`，可选） | 用户身份 | 身份由服务端绑定；只读 recall/about/自己的好感度/自己的 person；可写自己的记忆；**不能**读 persons/stats、不能写世界书/好感度开关/好感度、不能管理 |

- **管理令牌未配置时 fail-closed**：人员/迁移/审计/世界书写/book 等 admin-only 接口一律
  `403 { code: "ADMIN_TOKEN_NOT_CONFIGURED" }`；主令牌**不会**自动升级为 admin，只保留 service 身份
  （recall / memory / affinity / worldbook 读仍可用）。
- 世界书写默认 admin-only；只有显式 `UMEM_WORLDBOOK_WRITE=main` 才允许 service 令牌临时写入，
  且每次写都记 `worldbook-compat-main-write` 审计。读/resolve/inject 不在此限制内。
- 普通令牌冒充 owner：`GET /api/recall?as=qq:owner` → 403；POST 里带 `as`/`actor`/`author`/`source` 同样 403。
- 普通令牌的资源白名单见 `src/umem/CONTRACT.md` §8.2；其余接口一律 403。
- 迁移接口只允许读取「数据库目录（或 `UMEM_MIGRATE_DIR`）内」的 `social-v2.json`，且做真实路径（realpath）检查。
- `/health` 免鉴权，只返回 `{ ok, version, adminTokenConfigured }`；统计走鉴权的 `/api/stats`。
- token 比较用 SHA-256 定长 + `timingSafeEqual`，避免前缀时序侧信道。
- POSIX 下若已有 token 文件权限过宽，启动会打印警告（不含 token 内容）。
- 仍然：**不要把端口直接映射到公网、不要多进程共享 token 文件、不要把 token 写进日志或备份。**
- 主令牌是本机可信 service 身份，可以代表任意 `as`；不要把它发给团队成员。团队成员
  应使用各自的普通令牌绑定身份，或由上层认证网关转成固定身份。

多用户可通过 `UMEM_CLIENT_TOKENS` 注入 JSON 数组，例如
`[{"token":"...","as":"qq:1001"},{"token":"...","as":"qq:1002"}]`。
令牌只用于启动时匹配，不能通过请求体或查询参数改变绑定身份；生产环境应由外部密钥管理系统
注入并定期轮换，而不是把 JSON 写进仓库或日志。

### 升级与数据备份

- **升级前必须备份** `umem.db`、`umem.db-wal`、`umem.db-shm` —— 迁移会合并重复行，`git revert` 不能恢复数据。
- 迁移 `2026-10-24-02-merge-hardening` 会对「已跑过旧迁移」的库再执行一次合并扫描；
  旧迁移阶段已经丢失的字段值无法自动恢复，只能保证今后正确。
- 迁移/修复报告持久化在 `migration_report` 表（含 `expiresPolicies`、冲突数、每组策略与 merged IDs），
  `store.migrationReports` 与 `store.listMigrationReports()` 在重启后仍可读。
  `migration-audit`（敏感永久条目）按 id 去重，重复 repair 不会重复记账。
- 需要手动重跑幂等修复时：`node src/umem/cli.js repair-dedup`（打印合并/冲突/过期策略统计）。
- `migrate-socialv2` 是**整体事务**：中途失败会全部回滚（含 FTS 与审计），修复后重试即可完整导入；
  自动剥离开头的 UTF-8 BOM。

### CLI 迁移输出

```powershell
node src/umem/cli.js migrate-socialv2 --db <db> --path <social-v2.json> --json
```

输出字段：`imported / created / reactivated / renewed / updated / skipped / actualNew / path`。

### 外部大模型的数据边界

`src/extract/llm.js` **默认关闭**；只有显式开启、同时提供保留策略并具备**可验证的持久
llm_egress 审计**，才会把**候选窗口**（不是整库）发送到外部模型服务。

| 变量 | 作用 |
|---|---|
| `UMEM_LLM_ENABLED` | 默认 `off`；只有 `1/true/on` 才开启。关闭时抽取以 `LLM_DISABLED` 失败，不读 key、不联网、不创建审计库 |
| `UMEM_LLM_RETENTION_POLICY` | 开启时**必填**的 JSON：`{provider,endpointHost,retentionDays,trainingUse,approvedBy,policyId}`；缺失/非法创建即失败 |
| `UMEM_LLM_EGRESS_DB` | **开启时强烈推荐且默认要求**的 SQLite 持久审计路径：发送前 INSERT `outcome='attempt'`，结束后回填 `success/failure/retry` 与错误摘要；写失败则阻止发送 |
| `UMEM_LLM_EGRESS_LOG` | JSONL 审计路径；**不可验证、只用于开发测试**，必须同时显式设置 `UMEM_LLM_EGRESS_ALLOW_JSONL=1` |
| `UMEM_LLM_EGRESS_ALLOW_JSONL` | 默认 `off`。显式允许 JSONL/旧式回调等非持久 sink；生产不得开启 |
| `UMEM_LLM_MAX_INPUT_CHARS` | 单次发送字符上限（默认 100000）；超限**拒绝而不是截断**（截断会破坏 evidence 溯源） |
| `UMEM_LLM_MAX_RESPONSE_BYTES` | 响应体上限（默认 1 MiB），超限拒绝解析 |
| `UMEM_LLM_ENDPOINT` | 覆盖默认端点（测试/私有网关用）；host 必须与 `retentionPolicy.endpointHost` 精确匹配 |
| `UMEM_LLM_KEY_FILE` | API key 文件路径；旧部署也可继续使用 `OPENCODE_GO_KEY_FILE` |

**P8 默认安全边界**：`UMEM_LLM_ENABLED=1/true/on` 时，如果没有任何可验证的持久
`llm_egress` sink（至少 `UMEM_LLM_EGRESS_DB`，或调用方显式传入持久 sink 对象），
创建客户端即失败并返回稳定错误码 `LLM_EGRESS_SINK_REQUIRED`，0 次网络请求、不读 key。
JSONL 与旧式回调只有在显式开发测试开关下才被接受；审计写入失败则返回
`LLM_EGRESS_BLOCKED` 并阻止发送。默认 `off` 时保持纯 no-egress。

发送体有白名单：只有 `model / messages[role,content] / temperature`，调用方扩展字段不会被发送。
测试进程由 `tests/setup.mjs` 在运行时拦截非 loopback 网络，并由 `scripts/egress-guard.mjs`
静态扫描；真实 LLM 探针仍不在 `npm test` 白名单内。

重试策略：**只重试 429 / 5xx / 网络错误**（含超时）；4xx、认证失败、非法 JSON、空 content、
响应超限一律直接失败，错误信息不含 key 与用户内容。

部署前仍需明确：密钥权限、供应商的数据保留策略。

### 运行前提自检

`Store.init()` 先检查 SQLite 版本（>= 3.43）与 FTS5 `contentless_delete` 能力（临时虚拟表探测后即删），
再执行 schema；不满足时抛出「缺什么、要多少版本」的明确错误，而不是等到运行期才崩。独立
`plugins/umem-files` 的 schema 还使用 `contentless_unindexed`，因此其自检基线是 SQLite >= 3.47，
并同时探测这两个特性。

### 单机单库

WAL + 单进程写入，**不支持多副本部署**。多节点需要重新设计写入锁、迁移与审计一致性。

---

## 已知边界

- **世界书 v2 字段尚未实现**：递归触发、互斥组、冷却回合、群与说话人作用域在写入时会被明确拒绝（400），
  不会静默保存后不生效。实现它们需要单独排期与回归测试。
- **世界书书级预算已生效，但「跨书互斥/冷却」仍未实现**；book CRUD 是运维能力，默认 admin-only。
- **真实库迁移仍只允许副本演练**：`scripts/migration-rehearsal.mjs` 不写源库；上真库前必须停写、备份三件套。
- **印象聚类是启发式**（分词重合度 + 维度一致），不是向量聚类。够用，但不是最优。
- **`extract` 需要外部大模型**，本仓库不含模型调用凭据。
- **单机单库**，没有做多节点同步。

---

## 许可

本项目采用 [MIT 许可证](LICENSE)，版权所有 © 2026 rjyzzzz。
