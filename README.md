# umem · 统一记忆库

给对话 AI 用的三套能力：**长期记忆**（记得住人）、**知识注入**（只在需要时告诉它设定）、**关系温度**（知道什么时候该推进）。

不是又一个 RAG 封装。核心判断是：长期记忆要解决的不是"记得多"，而是三个决策——**记什么、此刻该想起什么、什么时候该忘**。

---

## 技术底座

**Node.js ≥ 22 + 内置 `node:sqlite`，零第三方依赖。** 不用 `npm install`，可完全离线运行。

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

但 v1 不假装支持：写入非默认的 v2 字段会被明确拒绝（400 并指出字段名），不会出现「保存成功但永不生效」。

---

## 快速开始

```bash
# 需要 Node.js >= 22
node src/umem/cli.js --help        # 建库 / 迁移 / 人员与权限管理
node src/umem/server.js            # 启动 HTTP 记忆接口
```

跑测试（逐个文件直跑；`node --test` 在部分沙箱会 EPERM）：

```bash
node src/umem/service.test.js              # 26 tests
node src/umem/data-consistency.test.js     # 25 tests  事务/去重/重写/迁移合并/过期策略
node src/umem/server.test.js               # 16 tests  HTTP 边界/身份/普通令牌范围
node src/umem/validation.test.js           # 20 tests  输入校验/分页/世界书 v2/迁移路径
node src/memory/index.test.js              # 12 tests
node src/extract/extract.test.js           # 19 tests
node src/extract/owner-time.test.js        # 14 tests  evidence 归属/时区/模糊修复
node src/extract/llm-boundary.test.js      # 14 tests  重试分类/响应上限/错误脱敏
node src/collect/collect.test.js           # 15 tests
node src/collect/onebot-timeout.test.js    # 6 tests   超时/响应上限
node src/collect/run-config.test.js        # 4 tests   配置不依赖固定盘符
```

**171 项单元测试，0 失败。**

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
**区分「服务身份」与「用户身份」**：

| 令牌 | 身份 | 说明 |
|---|---|---|
| 主令牌（`umem-token`） | 服务身份 | 可注入任意 `as`（真实说话人），等价于本机可信桥接；只给桥接进程 |
| 管理令牌（`UMEM_ADMIN_TOKEN`，可选） | 运维身份 | 人员授权/迁移/审计；普通读写接口也可用 |
| 普通令牌（`UMEM_CLIENT_TOKEN` + `UMEM_CLIENT_AS`，可选） | 用户身份 | 身份由服务端绑定；只读 recall/about/自己的好感度/自己的 person；可写自己的记忆；**不能**读 persons/stats、不能写世界书/好感度开关/好感度、不能管理 |

- 普通令牌冒充 owner：`GET /api/recall?as=qq:owner` → 403；POST 里带 `as`/`actor`/`author`/`source` 同样 403。
- 普通令牌的资源白名单见 `src/umem/CONTRACT.md` §8.2；其余接口一律 403。
- 迁移接口只允许读取「数据库目录（或 `UMEM_MIGRATE_DIR`）内」的 `social-v2.json`，且做真实路径（realpath）检查。
- `/health` 免鉴权，但只返回 `{ ok, version }`；统计走鉴权的 `/api/stats`。
- token 比较用 SHA-256 定长 + `timingSafeEqual`，避免前缀时序侧信道。
- POSIX 下若已有 token 文件权限过宽，启动会打印警告（不含 token 内容）。
- 仍然：**不要把端口映射到公网或隧道、不要多进程共享 token 文件、不要把 token 写进日志或备份。**

### 升级与数据备份

- **升级前必须备份** `umem.db`、`umem.db-wal`、`umem.db-shm` —— 迁移会合并重复行，`git revert` 不能恢复数据。
- 迁移 `2026-10-24-02-merge-hardening` 会对「已跑过旧迁移」的库再执行一次合并扫描；
  旧迁移阶段已经丢失的字段值无法自动恢复，只能保证今后正确。
- 需要手动重跑幂等修复时：`node src/umem/cli.js repair-dedup`（打印合并/冲突/过期策略统计）。

### 外部大模型的数据边界

`src/extract/llm.js` 默认把**候选窗口**（不是整库）发送到外部模型服务。

| 变量 | 作用 |
|---|---|
| `UMEM_LLM_ENABLED=0` | 完全禁用外部发送（离线/敏感环境），抽取会以明确错误失败 |
| `UMEM_LLM_MAX_INPUT_CHARS` | 单次发送字符上限（默认 100000）；超限**拒绝而不是截断**（截断会破坏 evidence 溯源） |
| `UMEM_LLM_MAX_RESPONSE_BYTES` | 响应体上限（默认 1 MiB），超限拒绝解析 |
| `UMEM_LLM_ENDPOINT` | 覆盖默认端点（测试/私有网关用） |

重试策略：**只重试 429 / 5xx / 网络错误**（含超时）；4xx、认证失败、非法 JSON、空 content、
响应超限一律直接失败，错误信息不含 key 与用户内容。

部署前仍需明确：密钥权限、供应商的数据保留策略。

### 运行前提自检

`Store.init()` 先检查 SQLite 版本（>= 3.43）与 FTS5 `contentless_delete` 能力（临时虚拟表探测后即删），
再执行 schema；不满足时抛出「缺什么、要多少版本」的明确错误，而不是等到运行期才崩。

### 外部大模型数据边界

`src/extract/llm.js` 会把候选聊天窗口发送到外部模型服务（默认 OpenCode Go）。
部署前需明确三件事：发送范围（只发候选窗口，不发整库）、密钥权限、供应商的数据保留策略。

### 单机单库

WAL + 单进程写入，**不支持多副本部署**。多节点需要重新设计写入锁、迁移与审计一致性。

---

## 已知边界

- **世界书 v2 字段尚未实现**：递归触发、互斥组、冷却回合、群与说话人作用域在写入时会被明确拒绝（400），
  不会静默保存后不生效。实现它们需要单独排期与回归测试。
- **印象聚类是启发式**（分词重合度 + 维度一致），不是向量聚类。够用，但不是最优。
- **`extract` 需要外部大模型**，本仓库不含模型调用凭据。
- **单机单库**，没有做多节点同步。

---

## 许可

尚未选定许可证。在补上之前，默认保留所有权利。
