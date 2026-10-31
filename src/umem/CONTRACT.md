# 统一记忆库（umem）契约

## 0. 目标

把「各个群聊/私聊各自独立的记忆」合并成**一个库**，并支持**按人的权限、按内容敏感度分级访问**。

现状问题（已确认）：
- 桥接的记忆存在 `social-v2.json` 的**每个会话对象**里（`activeTopics` / `pendingThoughts` / `memberImpressions`），
  读写都要带该会话的 `x-agent-token`，所以**私聊写的记忆在群里调不出来**。
- 印象模块 `src/memory/` 的 `impression` 表虽然是全局单表，但那是「别人对自我的印象」专用结构，
  装不下自由形式的 topics/thoughts。

本模块要成为**唯一真相源**：桥接与印象模块都读写它。

## 1. 硬约束

- Node.js ≥ 22，ESM（`"type": "module"`），**零第三方依赖**，只用内置模块 + `node:sqlite`
- 中文全文检索复用 `../memory/tokenize.js` 的 `tokenize()`（JS 侧 bigram），**不要自己写分词**
- 所有时间从构造时注入的 `now()` 取，便于测试
- 注释用中文
- 不写 TypeScript，不写 `.d.ts`
- 测试文件用 `node xxx.test.js` 直接跑（不要用 `node --test`，沙箱下会 EPERM）

## 2. 敏感度分级（用户已拍板：按内容敏感度）

| 值 | 名称 | 含义 |
|---|---|---|
| 0 | `normal` | 普通 —— 群里可以随便说 |
| 1 | `private` | 隐私 —— 只有熟识的人能听 |
| 2 | `confidential` | 机密 —— 只有主人和本人 |
| 3 | `sensitive` | 敏感 —— 只有主人 |

**默认值按来源会话推断**（`defaultSensitivity(originKind)`）：
- `group` → 0
- `private` → 1
- `manual` / `imported` → 0

## 3. 权限模型（ACL）

人是身份主体，主键 `person_id = 'qq:<QQ号>'`（也可为 `'name:<显示名>'`、`'ai'`、`'system'`）。

角色与默认可读等级：

| role | 默认 access_level |
|---|---|
| `owner` | 3 |
| `member` | 1 |
| `stranger` | 0 |

**可读判定 `canRead(person, mem)`**（三者满足其一即可读）：

1. `person.role === 'owner'` —— 主人全通
2. `mem.author === person.person_id` —— 自己写的自己总能看
3. `mem.sensitivity <= person.access_level`

**未知的人**（库里没有）视为 `stranger` / `access_level = 0`。

**关键安全约定**：`as`（以谁的身份查询）**必须由调用方服务端注入**，不能让 AI 自己填。
桥接要知道当前说话人是谁，由桥接传 `as`。本模块只负责按 `as` 裁剪，不负责识别身份。

**不可读的条目一律不出现在返回结果里**，只返回一个计数（`hidden`）和最高被隐藏等级（`hiddenMaxLevel`），
让 AI 能说「有些事我不能在这讲」。

## 4. 数据库 `state/umem.db`

见 `schema.sql`。基础四张表：

- `person` —— 身份与权限
- `memory` —— 统一记忆条目（topic/thought/impression/fact/event/note）
- `audit` —— 谁在何时以什么等级读了什么（审计）
- `memory_fts` —— FTS5 contentless + `contentless_delete=1`（否则撤回无法真删），
  索引 `tokenize(text)` 的结果

另有好感度三张表 `affinity` / `affinity_log` / `affinity_switch`，见 §6。

### 4.1 写入一致性（第一批修复）

**事务边界**：`Store._tx()` 可重入（`_txDepth > 0` 时直接加入外层事务，不重复 `BEGIN`）。
`Store.transaction(fn)` 是公开入口，service 层用它把「多个 store 调用 + 审计」包成一个原子操作。

| 操作 | 原子范围 |
|---|---|
| `remember()` | 同标签顶替 UPDATE + 去重命中 UPDATE / INSERT + FTS 写入 + 审计 |
| `forget()` | FTS 删除 + 主表删除（service 层连同 forget 审计） |
| `purgeExpired()` | FTS 批量删除 + 主表批量删除 + purge 审计（无删除时不写审计） |
| `updateMemory()` | 主表 UPDATE + FTS 重建 |

任一步失败整组回滚：不留孤儿 FTS 行、不留「主表有但检索不到」的条目。

**去重键（唯一真相）**

- 应用层与数据库层统一使用 **`(kind, subject, text)`，并忽略 `status = 'deleted'`**。
- 唯一索引：`uq_memory_kind_subject_text ON memory(kind, subject, text) WHERE status <> 'deleted'`。
- 旧索引 `uq_memory_origin_kind_text(origin_key, kind, text)` **已废弃并删除**：它不含 `subject`，
  会把「同一来源、同一正文、不同主体」错判成重复，导致应用层查不到 → `INSERT` → 撞约束 → 500。
- `origin_key` 不参与去重：它是「这条记忆从哪听来的」，会随新会话刷新，不是身份。
- `subject` 参与去重：同一句话关于不同的人，是两条不同的记忆。

**重新写入语义**（命中已有行时）

| 已有状态 | 行为 |
|---|---|
| `active` 且未过期 | 刷新 `updated_at` / 来源 / 敏感度（取 max，永不降级）；过期时间保持不变 |
| `active` 但已过期 | 续期：有默认 TTL 的 kind（thought 48h / topic 14d）按 TTL 续；否则清空 `expires_at`，让它重新可见 |
| `archived` | 重新激活（`status='active'`）——「重新写入 = 这条记忆重新出现」 |
| `deleted` | **不复活**。查询与唯一索引都排除 deleted，因此会新建一行，旧行保持 `deleted` |

**`expiresAt` 的三态语义**（必须严格区分）：

| 传入 | 行为 |
|---|---|
| 未提供（键不存在） | 沿用已有过期时间；新建时按 kind 的默认 TTL |
| 数字 / 日期字符串 | 以调用方为准（重新设定） |
| **显式 `null`** | **明确清除过期时间**（`expires_at = NULL`），记录会重新可见 |

HTTP 校验器 `validateMemoryInput()` 只在请求体里**真的出现** `expiresAt` 时才写这个键，
因此 `{"expiresAt": null}` 与不传 `expiresAt` 在语义上是两件事。

**结构迁移与升级**：`schema_migration` 表记录已执行迁移；`Store.init()` 在 exec schema 之后运行迁移，
每条迁移整体在一个事务里，失败不记账（下次启动重试）。

| 迁移 | 作用 |
|---|---|
| `2026-10-23-01-memory-dedup-key` | 合并重复行 → 删除旧索引 → 建新索引 |
| `2026-10-24-02-merge-hardening` | 对「已跑过 01」的库重扫残留重复；改用新的 expires / 冲突审计规则 |

合并规则（02 起）：

- 保留 id 最小行；`sensitivity` 取 max；任一行为 `active` 则结果 `active`；
- `created_at` 取最早、`updated_at` 取最晚；
- **`expires_at` 策略**：组内存在未过期时间 → 取**最晚的未过期时间**（保证可见）；
  全部已过期 → 取最晚的过期时间（如实保留）；全为 `NULL` → `NULL`。
  **有限 TTL 优先于「永久」**：不再因为某一行是 NULL 就把整条记忆永久化，
  避免敏感内容因一次合并被永久保留。采用的策略记入审计 `detail.expiresPolicy`
  （`future-max` / `expired-max` / `all-null`）与 `migrationReports[id].expiresPolicies`。
- `origin_key` / `origin_kind` / `evidence` / `evidence_ref` / `extra`：保留行优先；
  `extra` 浅合并补齐缺失键；冲突**写入审计**但不复制原文 ——
  `detail.conflicts[field] = { count, lengths, hashes, kept }`（hash = SHA-256 前 12 位），
  `extra` 只记冲突键名与数量。
- 合并会额外登记「敏感且永久」的 active 条目 id（`migration-audit`），供运维复核；
  该审计按 id 去重：重复 repair **不会重复记账**，新出现的条目仍会登记一次。
- 迁移/修复报告**持久化**在 `migration_report` 表（`migration_id` / `run_at` / `mergedGroups` /
  `mergedRows` / `conflicts` / `permanentSensitive` / `expiresPolicies` / 每组策略 detail / `signature`）。
  `store.migrationReports` 启动时从表回填，`store.listMigrationReports()` 可查历史。
  每个实际发生的合并组都有一条策略记录（**即使没有字段冲突**）；同一 `migration_id` 结果完全相同时
  不重复写报告（签名去重）。
- 迁移与 CLI 修复共用同一实现，但报告 `migration_id` 不同
  （`2026-10-24-02-merge-hardening` vs `cli-repair`），因此可区分。
- 手动重跑：`node src/umem/cli.js repair-dedup`（数据、审计、报告均幂等）。

> **升级前必须备份** `umem.db`、`umem.db-wal`、`umem.db-shm`。
> 01 阶段已经合并丢失的字段值（例如被覆盖的 evidence）**无法自动恢复**；
> 02 只能按新规则处理仍存在的重复行，并保证今后正确。

## 5. 各文件职责

### `constants.js`（**已由我写死，不要重新生成**）
导出 `SENSITIVITY`、`SENSITIVITY_NAMES`、`KINDS`、`ROLES`、`ROLE_DEFAULT_LEVEL`、
`STATUS`、`ORIGIN_KINDS`、`defaultSensitivity()`、`levelName()`、`clampSensitivity()`。

### `schema.sql`（**唯一 canonical，不要重新生成第二份**）

- 唯一读取点：`src/umem/storage/db.js` 的 `canonicalSchemaSql()`（`new URL('../schema.sql')`）；
  `src/memory/schema.sql` 属于独立 impressions 数据面，不是 umem core 的第二真源。
- 结构快照：`node scripts/schema-snapshot.mjs --out tests/fixtures/schema.expected.json`；
  `db:schema-check` 会比对 snapshot 与 fixture，并检查**列级** owner
  （`docs/schema-owners.md` 的 `## 列级 owner`，双向无遗漏、无陈旧项）。
- 迁移只追加；schema.sql 只描述最终形态。

### `acl.js`（**已由我写死，不要重新生成**）
导出 `resolvePerson()`、`canRead()`、`filterReadable()`、`redactMemory()`。

### `store.js`（**要生成**）
SQLite 读写层。`export class Store`，构造 `new Store({ dbPath, now })`。

必须有：
- `db` 属性（暴露 DatabaseSync，供 service 直接用）
- `init()` —— 执行 schema.sql
- `close()`
- `upsertPerson({ personId, display, role, accessLevel })` → 返回 person 行
- `getPerson(personId)` → 行或 null
- `grant(personId, accessLevel, note)` → 更新 access_level
- `listPersons()` → 全部
- `remember({ kind, subject, author, text, sensitivity, originKey, originKind, evidence, evidenceRef, extra, expiresAt })`
  → 写 `memory` + 同步写 `memory_fts`（`text_tokens` = `tokenize(text)`；FTS 行 id 与 memory.id 对齐，
  用 `INSERT INTO memory_fts(rowid, text_tokens) VALUES (?, ?)`）
- `updateMemory(id, patch)` → 更新字段并刷新 FTS
- `forget(id)` → **真删除**（`DELETE FROM memory` + `DELETE FROM memory_fts WHERE rowid = ?`）
- `getMemory(id)`
- `listMemories({ kinds, subject, status, limit })` → 不过滤权限，供上层裁剪
- `searchMemories({ query, kinds, subject, limit })` → FTS5 `MATCH`，中文走 bigram（用 tokenize 处理 query）
- `audit({ actor, action, target, detail })`
- `listAudit(limit)`
- `stats()` → `{ persons, memories, byKind, bySensitivity, byStatus }`
- `purgeExpired()` → 删掉 `expires_at` 已过的（给 pendingThought 用），返回删除条数

### `service.js`（**要生成**）
门面，把 Store + ACL 组合起来。`export class UnifiedMemory`，构造 `new UnifiedMemory({ dbPath, now })`。

- `recall({ as, query, kinds, subject, limit })`
  → `{ items: [redactMemory 后的条目...], hidden: N, hiddenMaxLevel: L, as: 'qq:xxx', accessLevel: L }`
  → 内部：先查候选（有 query 走 searchMemories，否则 listMemories），再用 `filterReadable` 裁剪；
    hidden = 被裁掉的条数，hiddenMaxLevel = 被裁条目里最高的 sensitivity
  → 每次 recall 写一条 audit
- `remember(input)` → 若没给 sensitivity，用 `defaultSensitivity(input.originKind)`；写 audit
- `forget(id, { as })` → 需要 `canRead` 否则抛错
- `patchMemory(id, patch, { as?, actor? })` → 只改
  `sensitivity / evidence / evidenceRef / extra / expiresAt / status`；
  改 `kind / subject / text` → 400 `MEMORY_IMMUTABLE_FIELD`；写 `memory.patch` 审计
- `replaceMemory(id, input, { as?, actor? })` → 同一事务内新建 + 归档旧行，
  `extra.replaces / extra.replacedBy` 双向链接，写 `memory.replace` 审计；
  正文相同 → 400 `MEMORY_REPLACE_UNCHANGED`，新正文已属于另一条 → 409 `MEMORY_KEY_CONFLICT`
- `about(subject, { as, limit })` → 关于某人的全部可读记忆
- `grant(personId, level)` / `upsertPerson(...)` / `listPersons()` / `getPerson()`
- `stats()` / `audit(limit)`
- `close()`

### `affinity.js`（**已由我写死，不要重新生成 —— 安全边界**）
好感度的**纯规则层**：无数据库、无 IO、无副作用，不 import 任何东西，能单独跑测试。
与 `acl.js` / `select.js` 同级，是安全边界。

导出 `AFFINITY_MIN` / `AFFINITY_MAX` / `AFFINITY_DEFAULT` / `AFFINITY_CAP_MEMBER` /
`AFFINITY_CAP_OWNER` / `AFFINITY_MAX_DELTA` / `AFFINITY_DAILY_CAP` / `AFFINITY_BANDS` /
`AFFINITY_SOURCES` / `AFFINITY_SCOPE_GLOBAL`、`capForRole()`、`clampAffinity()`、
`affinityBand()`、`clampDelta()`、`decideAffinityChange()`、`describeAffinity()`、
`affinityScopeFor()`、`resolveAffinityEnabled()`。

全系统【唯一】的夹紧实现是 `decideAffinityChange()`，细节见 §6。

### `server.js`（**要生成**）
本机 HTTP 服务，只监听 `127.0.0.1`。`export function startServer({ port, dbPath, tokenPath, now })`
返回 `{ server, port, close() }`。

鉴权：所有 `/api/*` 都要 `Authorization: Bearer <token>`；token 不存在则在 `tokenPath`
自动生成一个 32 字节 base64url 随机串（0600）。`/health` 免鉴权。

端点（全部 JSON）：
- `GET  /health` → `{ ok: true, version }`（★ 免鉴权，只回存活与版本；统计走 `/api/stats`）
- `GET  /api/person/:id`、`GET /api/persons`
- `POST /api/person` `{ personId, display, role, accessLevel }`
- `POST /api/person/grant` `{ personId, accessLevel, note }`
- `POST /api/memory` `{ kind, subject, author, text, sensitivity, originKey, originKind, evidence, evidenceRef, extra, expiresAt }`
- `PATCH /api/memory/:id` `{ sensitivity | evidence | evidenceRef | extra | expiresAt | status }`
  —— 正文/身份字段不可变；`status` 接受 `active/archived/restore/archive`
- `POST /api/memory/replace` `{ id, text, ... }` —— 新建一条并归档 id 指向的旧行；正文必填且必须不同；
  未提供的 `kind/subject/author/sensitivity/origin*/evidence*` 等字段沿用旧行（不得被校验器默认值覆盖）
- `GET  /api/recall?as=&q=&kinds=&subject=&limit=`
- `GET  /api/about?subject=&as=&limit=`
- `POST /api/forget` `{ id, as }`
- `POST /api/migrate/socialv2` `{ path }`
- `GET  /api/stats`、`GET /api/audit?limit=`

好感度端点（`originKey` 一律 `private:<QQ>` 或 `group:<群号>`）：
- `GET  /api/affinity?originKey=&personId=` → 单份（不存在则按初始值建档，不写流水）
- `GET  /api/affinity/list?originKey=` → 该会话全部（按值降序）
- `GET  /api/affinity/person?personId=` → 同一个人在**各会话**里的全部
- `GET  /api/affinity/enabled?originKey=` → `{ enabled }`
- `POST /api/affinity/adjust` `{ originKey, personId, delta | absolute, reason, actor, source }`
  —— `delta` 与 `absolute` 至少要给一个；`absolute` 必须 0~100 的数字
- `GET  /api/affinity/history?originKey=&personId=&limit=`
- `GET  /api/affinity/switches`、`POST /api/affinity/switch` `{ scope, enabled, note, actor }`

**本层不校验身份**：谁在说话、对谁，全由桥接服务端判定后作为 `originKey` / `personId` 传进来。

错误处理：参数缺失 400，权限不足 403，未找到 404，异常 500；返回 `{ ok: false, error }`。

### `migrate.js`（**要生成**）
`export function migrateFromSocialV2(svc, socialV2Path)` —— 把桥接 `social-v2.json` 里
每个会话的 `activeTopics` / `pendingThoughts` / `memberImpressions` 导入统一库。

映射规则：
- `activeTopics[]` → `kind='topic'`，`text` 取 `t.text`，`extra={ participants, pendingQuestion }`
- `pendingThoughts[]` → `kind='thought'`，`extra={ motivation, expiresAt }`
- `memberImpressions{}` → 每个 key（群友名字）一条 `kind='impression'`，
  `subject='name:<名字>'`，`text` 取该对象里的文本字段（形如 `{ text, note, tags, updatedAt }`，
  取 `text || note || JSON.stringify(...)`）
- `subject` 一律 `'self'`（除非上面另有说明）
- `author` = `'qq:' + (该会话 key 里的 QQ 号 或 'group:<群号>' 的群主占位)`；
  私聊会话用 `'qq:<对方QQ>'`，群聊会话用 `'group:<群号>'`
- `originKey` = 会话 key；`originKind` = 私聊→`private`、群聊→`group`
- `sensitivity` = `defaultSensitivity(originKind)`（私聊 1、群聊 0）
- **幂等**：同一 `(kind, subject, text)` 且 `active` 未过期已存在则跳过；
  `deleted` / `archived` / 已过期不阻挡（交给换写语义处理）
- **整体事务**：整个导入包在 `store.transaction()` 里，中途失败全部回滚（memory / FTS / audit / 计数）；
  修复故障后重试可完整导入
- **BOM 兼容**：读取时只剥离开头的 UTF-8 BOM；其他非法 JSON 仍然报错
- **计数**：`{ imported, created, reactivated, renewed, updated, skipped, actualNew }`，
  `imported = created + reactivated + renewed + updated`

### `cli.js`（**要生成**）
命令行入口 `node src/umem/cli.js <命令>`，用 `process.argv` 手工解析（不要引第三方）。

命令：
```
init                                    建库 + 写 schema
serve [--port 3110]                      起服务
person add <qq号> [--display X] [--role member] [--level 1]
person grant <qq号> <level> [--note X]
person list
remember --text "..." [--kind topic] [--author qq:x] [--subject self] [--sensitivity 1] [--origin-key private:x] [--origin-kind private]
recall --as qq:x [--q 关键词] [--kinds topic,thought] [--limit 20] [--json]
list [--as qq:x] [--json]
forget <id> --as qq:x
migrate-socialv2 [--path <social-v2.json>]
repair-dedup [--db <path>] [--json]       幂等修复：重扫重复行、重建索引、打印合并/冲突/策略统计
affinity list <会话key>
affinity get <会话key> <QQ号>
affinity add <会话key> <QQ号> <Δ> [--reason X]
affinity set <会话key> <QQ号> <0~100> [--reason X]
affinity history <会话key> <QQ号> [--limit 50]
affinity switch <on|off> [--note X]
affinity switch <会话key> <on|off> [--note X]
affinity switches
stats
audit [--limit 50]
```

`migrate-socialv2 --json` 输出：`imported / created / reactivated / renewed / updated / skipped / actualNew / path`。
默认 DB 路径为当前工作目录下的 `state/umem.db`，token 路径为 `state/umem-token`；
可用 `--db` / `--token` 或 `UMEM_DB` / `UMEM_TOKEN` 覆盖。
输出人类可读；带 `--json` 的输出纯 JSON（便于管道）。

### `service.test.js`（**要生成**）
直接 `node src/umem/service.test.js` 运行，自带极简断言（`assert` 内置模块），
**全部通过时打印 `OK <n> tests`，失败时打印失败详情并 `process.exit(1)`**。
用 `:memory:` 数据库。必须覆盖：

1. person 建档 / 授权
2. remember + recall 基本通路
3. **ACL：等级过滤** —— 0 级的人查不到 2 级的记忆
4. **ACL：`hidden` 计数与 `hiddenMaxLevel` 正确**
5. **ACL：owner 全通**
6. **ACL：自己写的自己总能看**
7. **ACL：未知的人按 stranger(0) 处理**
8. **中文检索**：写入「他特别爱较真」，用「较真」能召回（bigram 生效）
9. `forget` 真删除，且 FTS 里也没了（再搜搜不到）
10. `purgeExpired` 清掉过期 pendingThought
11. `migrateFromSocialV2` 导入 + **跑两次结果不翻倍**（幂等）
12. audit 有记录

### `package.json`（**要生成**）
`{ "type": "module", "private": true }`

### `index.js`（**要生成**）
统一导出 `UnifiedMemory`、`Store`、`startServer`、`migrateFromSocialV2`、常量、ACL 函数，
以及好感度常量与 `capForRole` / `clampAffinity` / `affinityBand` / `clampDelta` /
`decideAffinityChange` / `describeAffinity` / `affinityScopeFor` / `resolveAffinityEnabled`。

## 6. 好感度系统

AI 对「某个会话里的某个人」有一份好感度，由 **AI 自己提案涨跌，服务端强制限幅**。
规则层在 `affinity.js`（纯函数，安全边界，与 `acl.js` / `select.js` 同级），
存储层在 `store.js`，门面在 `service.js`，HTTP 端点在 `server.js`。

### 6.1 为什么粒度是「会话 × 人」

主键是 `(origin_key, person_id)`。**不是「一个会话一个值」**：
群里张三让你开心、李四惹你烦，揉成一个数会互相抵消，等于谁都没记住。
同理，同一个人在私聊和群里各有一份 —— 他在不同场合的相处方式本来就不一样。
`affinityByPerson(personId)` 提供跨会话的合并视角（用于回答「他整体上对我怎样」），
但底层始终是每会话独立的一行。

### 6.2 三张表

| 表 | 主键 | 关键字段 | 用途 |
|---|---|---|---|
| `affinity` | `(origin_key, person_id)` | `value`(CHECK 0~100)、`first_seen_at`、`updated_at` | 当前值。一行 = 一个会话里的一个人 |
| `affinity_log` | `id` | `at`、`before_v`、`after_v`、`proposed`、`applied`、`cap`、`capped_by`、`reason`、`actor`、`source` | 变更流水 |
| `affinity_switch` | `scope`（`'global'` / `'origin:<会话key>'`） | `enabled`(0/1)、`note`、`updated_at` | 运行期开关 |

索引：`idx_affinity_person(person_id)`、`idx_affinity_origin(origin_key, value DESC)`、
`idx_affinity_log_scope(origin_key, person_id, at)`。

`affinity_log` **单独一张表而不是只写 `audit`**：`audit` 存的是「谁读了什么」，
而这里要能回答「这个值是怎么一步步变成现在这样的」。
其中 **`proposed` 与 `applied` 的差额就是被限幅吃掉的部分**，
`capped_by` 指明是被哪一层吃掉的（`null | delta | daily | role | range`）。

`affinity_log` 的 `source` 只有 `ai | owner | system` 三种（有 CHECK 约束）。
写值与写流水**必须同生同灭**（`store.saveAffinity()` 里一个事务）：
否则会出现「值变了但没有流水」（事后无法解释值是怎么来的）或
「有流水但值没变」（额度被白白扣掉）。

`affinity_switch` 放库里而不是 config.json：管理员要在**运行期**随时开关，
不该为了关一个群去改文件、更不该重启桥接。改库即时生效且天然可审计。

### 6.3 夹紧顺序**不可交换**

`decideAffinityChange()` 是全系统唯一的夹紧实现。AI 走 `delta` 的路径顺序固定为：

**单次幅度 → 24h 额度 → 角色上限 → 取值区间**

- 顺序不能换：**先夹上限会让「额度」把已经到顶的值算成有效变动，额度被白白吃掉**。
  例如当前已在上限、AI 提案 +5：先夹上限则 applied=0 但额度已扣，AI 当天就白亏一次机会。
- `cappedBy` 记录**最后**生效的那一层。
- 非数字一律当 0（不动），绝不放大；`clampAffinity(NaN)` 返回初始值 50 而不是 0。
- 管理员走 `absolute` 的路径**只看角色上限与取值区间**，
  不受单次幅度与 24h 额度限制（那两层是用来管 AI 的），但**仍受角色上限** ——
  给普通人设 95 也会被压回 80。

### 6.4 上限由 `person.role` 现算，**不存进表里**

`capForRole(role)`：`owner` → 100，其余（含未知/缺失角色）→ 80。
`AFFINITY_CAP_MEMBER = 80`，`AFFINITY_CAP_OWNER = 100`。

**未知/缺失角色一律按普通人 80 处理，绝不 fail-open 到 100** ——
这和 `acl.js` 里「库里没有的人按 stranger(0)」是同一个取向。

不把上限存进 `affinity` 表的原因有两条：

1. 存下来就会有「**授权改了但上限没跟着变**」的不一致：今天给某人提成 owner，
   他历史行的 `cap=80` 还是旧的。
2. **给了篡改面**：表里多一个字段，就多一个可以被改大、且改了没人能立刻发现的地方。

同理，**上限绝不允许由 AI 传参指定** —— 否则 AI 只要自称对方是管理员，
就能把普通人的好感度刷到 80 以上。这与「`as` 不能由 AI 填」是同一条铁律。

### 6.5 24h 额度口径的两个要点

额度常量是 `AFFINITY_DAILY_CAP = 15`，口径是**滚动 24 小时**的 `Σ|applied|`
（`store.affinitySpent24h()` 的 SQL）。两个口径都必须对：

1. **只算 `applied`，不算 `proposed`** —— 被夹掉的部分没落地，不该占额度。
2. **只算 `source='ai'`** —— 管理员手动设定（`absolute`）与系统变更**不占 AI 的额度**。

第 2 条是 CLI 实测踩到的真 bug：管理员手动把某人设到 95 → 那一下落地 `+30`
（50→80，被角色上限压过）→ 直接把 AI 当天的额度吃光，AI 之后 24 小时完全动不了。
所以 `affinitySpent24h` 的 SQL 里带了 `AND source = 'ai'`。

为什么用**滚动 24h** 而不是自然日：自然日会被「等到 0 点再刷一轮」绕过，
而且跨零点的对话要人为切两段，解释起来更绕。
为什么**两个方向都算**（`Σ|applied|`）：单向上限只挡得住「刷高」，
挡不住「一天之内把谁踩到底」。

### 6.6 空操作去重

`applied === 0` 时（已在上限 / 额度耗尽 / 提案 0）不再写流水与审计；
但**也不一刀切不留痕**：同一个 `(会话, 人)` **每小时最多留一条** `applied=0` 的记录
（`NOOP_LOG_WINDOW_MS = 60 * 60 * 1000`）。这样「AI 在硬顶上限」这件事仍然查得到，
又不会淹掉日志。命中去重时返回 `deduped: true`。

**它防的是什么**：旧引擎（ChatArchive，即本模块要取代的旧存档）没有这道闸，
模型把「越高越好」饱和之后**每回合重复写一次 100/100，实测刷出 131 条**无意义记录，
全部永久留在存档和上下文里。
所以 `affinityAdjust()` 的返回值里明确带 `noop`，
桥接也会把「这次没有变化（受限：X）。不要重试。」回给模型 —— 旧引擎缺的就是这句话。

### 6.7 开关三层与优先级

| 层 | 位置 | 谁改 | 生效时机 |
|---|---|---|---|
| 部署总闸 | `qq-bridge/config.json` 的 `socialV2.affinity.enabled` | 运维 | **重启桥接** |
| 全局开关 | 库里 `affinity_switch` 的 `scope='global'` | 管理员运行期（QQ 私聊 / CLI） | 立即 |
| 会话覆盖 | 库里 `affinity_switch` 的 `scope='origin:<会话key>'` | 同上 | 立即 |

桥接侧 `affinityConfigured()` 是「config 打开 **且** umem 可用」；
库侧 `resolveAffinityEnabled(originKey, { global, perOrigin })` 的优先级是
**会话覆盖 > 全局 > 默认开**。

- 会话一旦被显式设置过，就完全以它为准 —— 包括「全局关了但我要单独开这个群」。
  这样「全局关掉」不会把某个群的单独设置也抹掉，反过来也一样。
- **库里的开关默认值是「开」而不是「关」**：真正的总闸是 config.json（部署级、重启才变）。
  如果这里也默认关，配置打开后还得再敲一次命令才能生效，排查时极易误判成「没生效」。
- 两层的职责不能混：config 是部署级总闸，库里的开关是给管理员在运行期用的。

### 6.8 开关必须拦住**写入**

`affinityAdjust()` 在算任何东西之前先查 `affinityEnabled(key)`，
关着就抛 403「该会话的好感度功能已关闭（管理员可发送「好感度开」恢复）」。

**不能只是不显示**：否则管理员关掉之后，值照样在背后被改 —— 开关就成了骗人的摆设。
桥接侧同样先拦一道（`affinityConfigured()` 不满足直接 403），
并把 umem 的 403 **原样透传**给 AI，否则 AI 会把「被管理员关了」误判成「服务挂了」从而重试。

### 6.9 信任边界

好感度没有新增信任面，规则与 `as` 同级：

- `originKey`（这是哪个会话）由**桥接服务端从真实消息判定**，不由 AI 传。
- `personId`（对谁）也由桥接从**会话真实成员**解析后传入：
  私聊里目标被强制为会话对方本身（AI 传任何 target 都忽略）；
  群聊里 target 必须能对上「最近真实出现过的人」，对不上直接拒绝。
- 本层**再次**从库里读 `role` 来决定上限 —— 即使调用方撒谎，
  也只能影响「给谁记账」，影响不了「这个人能到多高」。
- `originKey` 必须是 `private:<QQ>` 或 `group:<群号>`（`ORIGIN_KEY_RE`），来历不明的 key 一律拒收。

#### 6.9.1 身份一律以 QQ 号为准，昵称只是显示名

**存储层天生就是 QQ 绑定的**：主键 `(origin_key, person_id)` 里的 `person_id` 是 `qq:<QQ号>`。
所以群友改昵称**不会丢好感度、也不会串到别人身上**。但「查找路径」必须同样严格：

1. **昵称匹配默认关闭**（`config.json` 的 `socialV2.affinity.allowNameTarget`，默认 `false`）。
   理由：群友随时能改昵称，**用昵称当身份就等于把「改成别人的名字」变成冒领入口**。
2. 即使打开昵称匹配，**同名对应 ≥2 个不同 QQ 号时一律返回 null**，绝不「取最近出现的那个」。
   同名拒绝 = 让 AI 改用 QQ 号，而不是让它猜。
3. 提示词里渲染好感度时**永远带上 QQ 号**（`昵称（QQ 123456）：62/100`），
   私聊则渲染成「你对对方：…」。这样 AI 会自然学会用号，而不是记一个会变的名字。
4. `resolveAffinityTargetPerson()` 是这条规则的唯一实现（纯函数，在 `qq-bridge/src/umem-client.js`），
   有 12 项测试覆盖（含「重名必须拒绝」「改名不把人拆成两个」）。

> 实证：改名后只要**旧昵称还在最近消息窗口内**，用旧名仍能解析到同一个 QQ（不会丢人）；
> 但旧名一旦滑出窗口就再也对不上 —— 这就是必须用 QQ 号的原因。
> 另外私聊会话的 `recentMessages.sender` 是 `"私聊"` / `"我"` 这类**占位标签而非人名**
> （实测该会话出现过的 sender 只有这三种），所以私聊渲染不带昵称前缀。

### 6.10 常量与档位

| 项 | 值 |
|---|---|
| 取值区间 | `AFFINITY_MIN = 0` ~ `AFFINITY_MAX = 100` |
| 初始值 | `AFFINITY_DEFAULT = 50`（中性；离普通人的天花板 80 还有充足空间） |
| 单次幅度 | `AFFINITY_MAX_DELTA = 5`（`±5`） |
| 24h 额度 | `AFFINITY_DAILY_CAP = 15` |
| 上限 | owner 100，其余 80 |

档位 `AFFINITY_BANDS`（从高到低，`affinityBand` 取第一个命中的）：

| 区间 | 档位 |
|---|---|
| 80~100 | 亲密 |
| 60~79 | 好友 |
| 40~59 | 熟 |
| 20~39 | 认识 |
| 0~19 | 陌生 |

普通人的上限是 80，也就刚好落在「亲密」这一档的下沿（测试里 `affinityBand(80) === '亲密'`），
再往上不可达 —— 这是有意的。

## 7. 不要做的事

- 不要改 `src/memory/` 下的任何文件
- 不要引第三方包
- 不要把 `impression` 表搬过来（印象模块继续用它自己的库；本模块只做统一记忆）
- 不要在日志里打印记忆正文（隐私）
- **不要把好感度上限存进表里**（要由 `person.role` 现算，理由见 §6.4）；
  **不要让 AI 传角色或上限**；**不要绕过 `affinity.js` 自己夹数值**
- **不要把「开关」做成只挡显示**：开关必须拦住写入（§6.8）

## 8. 信任边界与部署前提（第二批加固）

本模块**只有一个信任根：`Authorization: Bearer <token>`**。token 代表「本机可信桥接进程」，
服务只监听 `127.0.0.1`（`server.listen(port, '127.0.0.1')`），token 文件首次生成时写入 `0600`。

因此 `as` / `actor` / `source` 这些调用方提交字段的**可信性完全来自 token 未泄露**这一前提：

- `as`：以谁的身份读。桥接从真实消息判定，AI 拿不到这一层。
- `actor`：审计里的发起人。
- `source`：`ai | owner | system`，决定这条好感度流水算不算 AI 的 24h 额度。

**本层刻意不做多租户/能力拆分**：在「单机单库 + 单桥接进程」的部署下，引入多 token 只会
制造虚假的安全感，还会破坏桥接的既有调用。真正要做的是守住下面这些前提。

已实施的加固：

| 项 | 状态 |
|---|---|
| `/health` 只返回 `ok` / `version`，不再暴露记忆与好感度分布 | ✅ |
| token 比较改为「SHA-256 定长 + `timingSafeEqual`」，消除前缀时序侧信道 | ✅ |
| 非法 `source` 返回 400，不再静默降级成 `ai`（审计来源不可伪造性） | ✅ |
| 空/空白 token 文件重新生成，避免 `'' === ''` 认证失效 | ✅ |
| 响应与错误信息中不含 token | ✅ |

**条件性风险（尚未发生，取决于部署方式）**：

1. 把端口映射到公网、经隧道/反向代理暴露；
2. 多进程/多个工具共享同一个 token 文件；
3. token 被写进日志、备份、容器镜像或共享目录；
4. 让 AI/模型能直接访问该端口（绕过桥接自行构造 `as=owner`、`source=system`）。

以上任一成立，`as` / `actor` / `source` 就可以被伪造，必须先做能力拆分
（只读 / 写入 / 管理三类 token）与独立管理密钥，再扩大暴露面。
在「本机 loopback + token 未泄露」的现状下，这属于**理论风险**，不是已经发生的攻击。

**可选的能力拆分（`UMEM_ADMIN_TOKEN`）**

**未配置时 fail-closed**：以下 admin-only 接口一律返回
`403 { ok:false, code:"ADMIN_TOKEN_NOT_CONFIGURED" }`；主令牌**不会**自动升级为 admin，
只保留 service 身份（recall / memory / affinity / worldbook 读仍可用）。
配置后，这些接口只认管理令牌；主令牌访问返回 403（`ADMIN_TOKEN_REQUIRED`）。

| 接口 | 用途 |
|---|---|
| `POST /api/person`、`POST /api/person/grant` | 建档 / 授权 |
| `POST /api/migrate/socialv2` | 社交库迁移 |
| `GET /api/audit` | 审计查询 |
| `POST /api/worldbook/entry`、`POST /api/worldbook/entry/delete` | 世界书写（默认 admin-only） |
| `/api/worldbook/book(s)`、`/api/worldbook/book/delete` | 世界书书 CRUD |

世界书写有一个**显式**过渡期开关：`UMEM_WORLDBOOK_WRITE=main` 时 service 令牌可写，
每次写都记 `worldbook-compat-main-write` 审计（含 token 指纹前 8 位）；其它 admin-only
接口不因此放开。未设置该变量时默认 admin。

启动时若未配置管理令牌，会打印一次
`admin token not configured: admin-only endpoints disabled`；`/health` 返回
`adminTokenConfigured:false`。

> 部署注意：桥接当前会调用 `person/grant` 与世界书写。启用 admin 拆分前，要么给桥接进程
> 配置管理令牌，要么把人员管理改走 CLI；世界书写可临时设 `UMEM_WORLDBOOK_WRITE=main`，
> 但应按版本计划移除。

### 8.1 服务身份 vs 用户身份（两类令牌）

| 令牌 | 身份语义 | 权限 |
|---|---|---|
| 主令牌（`umem-token`，首次启动生成） | **服务身份**：本机可信桥接进程 | 可注入任意 `as`（真实说话人）；全部读写接口 |
| 管理令牌（`UMEM_ADMIN_TOKEN`，可选） | **运维身份** | 管理接口 + 普通读写接口 |
| 普通令牌（`UMEM_CLIENT_TOKEN` + `UMEM_CLIENT_AS`，或 `UMEM_CLIENT_TOKENS`，可选） | **用户身份**：身份由服务端绑定 | 只能以绑定身份访问；**不能**指定 `as` / `actor` / `source`；不能访问管理接口 |

普通令牌的判定规则（`server.js`）：

- GET：请求里出现 `as` 且 `as !== UMEM_CLIENT_AS` → 403；不带 `as` 时服务端自动填入绑定身份。
- POST：body 里出现 `as` / `actor`（且不等于绑定身份）或 `source !== 'ai'` → 403；
  否则服务端把 `as` / `actor` 覆盖成绑定身份。
- 配置了 `UMEM_CLIENT_TOKEN` 却没配 `UMEM_CLIENT_AS` → 启动直接抛错。
- `UMEM_CLIENT_TOKENS` 可配置 JSON 数组 `[ {"token":"...", "as":"qq:..."}, ... ]`，
  为团队成员提供多个固定身份；每个条目都必须同时有非空 `token` 与 `as`。

**主令牌 = 服务身份 = 完全信任**：它必须能注入真实说话人，否则桥接无法工作。
因此主令牌只应交给桥接进程，不能给插件、子代理或 AI；需要给第三方读权限时，用普通令牌。

### 8.2 普通令牌的资源白名单

普通令牌只代表**一个具体的人**，因此只允许访问下面这些资源（其余一律 403，
错误信息为「普通令牌无权访问该接口」）：

| 方法 | 路径 | 规则 |
|---|---|---|
| GET | `/api/recall`、`/api/about` | 允许（ACL 按绑定身份裁剪） |
| GET | `/api/affinity`、`/api/affinity/person`、`/api/affinity/history` | 仅当 `personId` == 绑定身份 |
| GET | `/api/affinity/enabled` | 允许（只返回开关布尔值） |
| GET | `/api/person/:id` | 仅当 `id` == 绑定身份 |
| POST | `/api/memory` | 允许，`author` 强制为绑定身份 |
| POST | `/api/forget` | 允许（ACL 按绑定身份判断可删） |

**明确拒绝**：`/api/persons`（全量人员）、`/api/stats`、`/api/audit`、
`/api/affinity/list`（全会话好感度）、`/api/affinity/switches`、
`/api/affinity/adjust`（任何人的好感度写入，含自己）、`/api/affinity/switch`、
所有 `/api/worldbook/*` 写入与读取、`/api/person` 与 `/api/person/grant`、
`PATCH /api/memory/:id`、`POST /api/memory/replace`（metadata/正文修改只给服务身份或 admin）、
`/api/migrate/socialv2`。

> 为什么普通令牌连「自己的好感度」也不能写：好感度是服务端对会话的记账，
> 不是用户可自报的字段；写入口径必须与 `as` 同级（§6.9）。需要写入请走主令牌/管理令牌。

### 8.3 迁移文件路径边界

`POST /api/migrate/socialv2` 只接受**真实路径位于允许目录内**的 `social-v2.json`：

- 默认允许目录 = 数据库文件所在目录；可用 `UMEM_MIGRATE_DIR` 追加一个目录；
- 校验用 `realpath`（解析符号链接）+ `statSync().isFile()`，
  目录外路径、`../` 穿越、指向目录外的符号链接、错误 basename 全部 403；
- 该接口同时受管理令牌保护（见 §8）。

## 9. 输入校验与错误码（第三批）

所有 HTTP 输入在 `server.js` 边界统一交给 `validate.js`（手写校验器，零依赖）处理：

| 字段 | 规则 |
|---|---|
| `text` | 必填字符串，1 ~ 64 KiB |
| `kind` | `topic/thought/impression/fact/event/note` |
| `subject` | 字符串 ≤ 200，默认 `self` |
| `author` / `as` / `actor` / `personId` | 字符串 ≤ 64，拒绝控制字符 |
| `sensitivity` | 整数 0~3 |
| `originKind` | `private/group/manual/imported` |
| `evidence` | 字符串 ≤ 8 KiB（允许换行） |
| `evidenceRef` | 字符串 ≤ 512 |
| `extra` | 序列化后 ≤ 8 KiB |
| `expiresAt` | epoch 毫秒或可解析日期 → 统一转 epoch；**显式 `null` = 清除过期时间** |
| `limit` | 整数 1~500（`/api/audit`、`/api/worldbook/list`、`/api/worldbook/injections`、`/api/affinity/history`、`/api/recall`、`/api/about` 统一） |
| `scanText` | 字符串 ≤ 200 KiB（`/api/worldbook/resolve`） |
| `options` | 必须是对象，序列化后 ≤ 16 KiB（`/api/worldbook/resolve`） |
| `entryIds` | 字符串数组，≤ 200 项、单项 ≤ 64（`/api/worldbook/inject`） |
| `turn` | 整数 0 ~ 1,000,000 |
| `PATCH /api/memory/:id` | 只接受 `sensitivity/evidence/evidenceRef/extra/expiresAt/status`；`kind/subject/text` → 400 `MEMORY_IMMUTABLE_FIELD` |
| `POST /api/memory/replace` | `id` 正整数；`text` 必填且必须与旧正文不同（`MEMORY_REPLACE_UNCHANGED`）；新正文已属于另一条 → 409 `MEMORY_KEY_CONFLICT` |
| 世界书条目 | `id` 限 `[A-Za-z0-9_.:-]{1,64}`；`title` ≤ 200；`content` ≤ 64 KiB；关键词数组 ≤ 50 条 |

错误码约定：

- **400**：客户端输入错误（类型/长度/枚举/范围/JSON 大小），**校验失败不产生任何写入**；
- **409**：明确的唯一约束冲突（`uq_memory_kind_subject_text`），不回显底层 SQL 细节；
  `POST /api/memory/replace` 的新正文命中另一条记忆同样返回 `MEMORY_KEY_CONFLICT`；
- **500**：真正的内部故障（磁盘、SQLite 损坏、FTS/事务错误等）——**不得**被伪造成 4xx。

`mapError()` 委托 `src/shared/errors/index.js:normalizeError()`，顺序：
显式 `status`/`code` → `ValidationError`(400) → `UNIQUE`(409) → 明确的权限文本(403) →
明确的「未找到」(404) → 其余一律 500（消息只回「内部错误」）。
响应固定带机器可读 `code`（如 `ADMIN_TOKEN_NOT_CONFIGURED`、`WORLDBOOK_V2_UNSUPPORTED`、
`AUTH_FAILED`），人类可读 `error` 可以改，`code` 不随文案漂移。
**不再**把 `/cannot|permission|unauthorized/` 之类宽泛文本判成 403。

未知字段在边界被丢弃，不会透传到存储层。

### 9.1 世界书 v2 字段：写入即拒绝

v1 运行时只实现：关键词匹配 / `constant` / `activationLogic` / 预算裁剪 / `sessions` 与 `blockSessions` 作用域。
以下字段**写入时一律 400 `WORLDBOOK_V2_UNSUPPORTED` 拒绝**（检查在 `service.worldBookUpsert`，
同时覆盖 HTTP、CLI 与内部调用），绝不「保存成功但运行时不生效」：

- `recursive: true`
- `maxRecursiveDepth > 0`
- `exclusiveGroup` 非空
- `allowMultipleInGroup: true`
- `cooldownTurns > 0`
- `scope.groups` / `scope.speakerIds` / `scope.blockGroups` 非空

字段清单/默认值/是否非默认/结构化比较的**唯一真源**是
`src/umem/domain/worldbookCapability.js`（`WORLDBOOK_V2_FIELDS`）。`validate.normalizeWorldBookV2Input()`
与 `service._assertWorldBookV2Unsupported()` 都从这张表派生，新增字段不再需要改两处。
`scope` 比较使用「对象键排序 + 数组 canonical 排序」的结构化比较，键顺序不同不会被误判。

**先规范化再判断**（`validate.normalizeWorldBookV2Input()`，三条路径共用）：

| 字段 | 类型要求 |
|---|---|
| `recursive` / `allowMultipleInGroup` | 必须真布尔值（`1` / `'true'` 一律 400） |
| `maxRecursiveDepth` / `cooldownTurns` | 必须真整数（`'3'` 一律 400，不做字符串强转） |
| `exclusiveGroup` | 字符串 |
| `scope` | 对象或 JSON 字符串；`groups/speakerIds/blockGroups/sessions/blockSessions` 必须是字符串数组，`global` 必须是布尔值 |

**编辑历史条目的例外**（否则旧版本存过的 v2 条目将永远无法再编辑）：

- 传入值与库中已存值**完全相同**（编辑其它字段时原样回传）→ 放行；
- 把字段从非默认改回默认（清理配置）→ 放行；
- 「默认 → 非默认」或「改成另一个非默认值」→ 仍然 400。

未来实现完整 v2 时，再移除这些拒绝，并补：递归深度、互斥组优先级、冷却记账、作用域矩阵的回归测试。

### 9.1.1 世界书「书」（book）CRUD 与预算

`worldbook_book` 不再是空表。接口（默认 admin-only，见 §8）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/worldbook/books` | 列出书（`includeDisabled=0` 只看启用） |
| GET | `/api/worldbook/book?id=` | 取单本；不存在 → 404 `WORLDBOOK_BOOK_NOT_FOUND` |
| POST | `/api/worldbook/book` | 新建/全量更新（`id/title` 必填；其余缺省 = 不变） |
| POST | `/api/worldbook/book/delete` | 删除书；**只清空条目的 `book_id`，不销毁条目** |

书级 `maxEntries` 与 `charBudget` 在 `worldBookResolve` 中按 `bookId` 分组累计生效；
禁用书下的条目不参与激活（`dropReason='book_disabled'`）。新增/更新/删除均写审计
（`worldbook-book-create/update/delete`）。

### 9.2 启动自检

`Store.init()` 先检查 SQLite >= 3.43 与 FTS5 `contentless_delete`（创建临时虚拟表探测后立即删除），
再执行 schema。版本或能力不满足时抛出明确错误，而不是让 schema 以晦涩的语法错误失败。
