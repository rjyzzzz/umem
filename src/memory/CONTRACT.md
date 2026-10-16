# 印象记忆库 · 接口契约 v1

> 建立：2026-09-25 ｜ 状态：**冻结，可作为实现依据**
> 用途：外派给 OpenCode 实现时，这份契约就是唯一接口定义（implementation-agnostic）。
> 关联：`07_课题设计_他人印象分析.md`（设计）、`03_记忆库模块设计草案.md`（早期草案）

---

## 0. 技术约束（硬性）

| 项 | 约束 |
|---|---|
| 运行时 | **Node.js ≥ 22**（本机 v24.20.0），**ESM** |
| 存储 | **`node:sqlite` 内置模块**（`DatabaseSync`），**零第三方依赖** |
| 全文检索 | SQLite **FTS5**（本机实测可用） |
| 中文分词 | ★ **JS 侧 bigram 分词**，把 bigram 用空格拼成"伪英文"存进普通 FTS5 列 |
| 依赖 | **不允许**任何 `npm install`（沙箱网络不稳，且要求可离线） |
| 编码 | 全部 UTF-8；中文注释允许（.js 不是 .ps1） |
| 测试 | 用 `node:test` + `node:assert`（内置，零依赖） |

### 0.1 为什么是「JS 侧 bigram + 普通 FTS5 列」（**实测结论，别再改**）

实测的三条硬事实：

| 事实 | 证据 |
|---|---|
| FTS5 默认 `unicode61` 分词器**对中文完全失效** | 整段中文被当成 1 个 token |
| FTS5 `trigram` 分词器对 **1~2 字中文词静默返回 0** | `MATCH('考研')` → 0 命中，**不报错** |
| ★ **JS 侧 bigram 分词写进普通 FTS5 列** | **50k 条实测 0.18ms**（对比 `LIKE` 4.03ms，快 22×），2 字词/子串/跨词全部命中，且白拿 `bm25()` 排序 |

**实现方式**：
```js
// 中文：切成相邻 2 字（bigram）+ 单字
// "他在准备考研" -> "他在 在准 准备 备考 考研 他 在 准 备 考 研"
// 英文/数字：整词小写
// 然后把结果用空格拼成一个字符串，存进 FTS5 列
```

---

## 1. 数据模型（SQLite schema）

```sql
-- 印象条目：别人对你的一句评价/观察
CREATE TABLE impression (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  source_peer   TEXT NOT NULL,      -- 谁说的（匿名 id，如 'peer:A'）
  target        TEXT NOT NULL DEFAULT 'self',  -- 关于谁
  statement     TEXT NOT NULL,      -- 印象正文（一句话，可独立读懂）
  dimension     TEXT NOT NULL,      -- 受控词表，见 §2
  polarity      TEXT NOT NULL,      -- positive | negative | neutral | mixed
  evidence      TEXT NOT NULL,      -- ★ 原文逐字片段（不许改写）
  evidence_ref  TEXT,               -- 原始出处（会话/消息 id）
  context       TEXT NOT NULL,      -- private_chat | group | user_reported
  spontaneity   TEXT NOT NULL,      -- spontaneous | elicited | unknown
  said_at       INTEGER,            -- 对方说这话的时间（epoch ms）
  confidence    REAL NOT NULL DEFAULT 1.0,
  salience      REAL NOT NULL DEFAULT 0.5,
  created_at    INTEGER NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active',  -- active | archived | deleted
  CHECK (dimension IN ('personality','ability','social','emotion','values','habit','relation','appearance')),
  CHECK (polarity IN ('positive','negative','neutral','mixed')),
  CHECK (spontaneity IN ('spontaneous','elicited','unknown')),
  CHECK (status IN ('active','archived','deleted'))
);

-- ★ FTS5 索引（bigram 列）
-- ★★ 必须带 contentless_delete=1：
--    默认的 contentless 表（content=''）**不支持 DELETE**，
--    实测报错 "cannot DELETE from contentless fts5 table"，
--    会让「参与者撤回」无法真删数据、破坏伦理要求的可撤回权。
--    contentless_delete 需 SQLite >= 3.43（本机实测 3.53.4，可用）。
CREATE VIRTUAL TABLE impression_fts USING fts5(
  statement_tokens,     -- statement 的 bigram 化结果
  evidence_tokens,      -- evidence 的 bigram 化结果
  content='',           -- contentless：数据由 impression 表管
  contentless_delete=1, -- ★ 允许 DELETE
  tokenize='unicode61'
);

-- 参与者与知情同意
CREATE TABLE participant (
  peer_id       TEXT PRIMARY KEY,
  display       TEXT,
  consented_at  INTEGER,
  consent_note  TEXT,
  can_withdraw  INTEGER NOT NULL DEFAULT 1,
  withdrawn_at  INTEGER,
  msg_count     INTEGER NOT NULL DEFAULT 0
);

-- 画像快照
CREATE TABLE persona_snapshot (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  generated_at  INTEGER NOT NULL,
  peer_count    INTEGER,
  impression_count INTEGER,
  report_path   TEXT,
  payload       TEXT
);
```

---

## 2. 受控词表（**必须固定**，否则聚类会散）

```js
export const DIMENSIONS = Object.freeze([
  'personality', // 性格特质
  'ability',     // 能力/学业/工作
  'social',      // 社交方式
  'emotion',     // 情绪特征
  'values',      // 价值观/立场
  'habit',       // 生活习惯
  'relation',    // 与你的关系感受
  'appearance',  // 外貌/形象（敏感，报告里聚合展示）
]);
export const POLARITIES = Object.freeze(['positive', 'negative', 'neutral', 'mixed']);
export const SPONTANEITY = Object.freeze(['spontaneous', 'elicited', 'unknown']);
export const CONTEXTS = Object.freeze(['private_chat', 'group', 'user_reported']);
```

---

## 3. 模块结构与导出接口

```
memory/
├── index.js        # 门面：ImpressionStore 类（唯一对外入口）
├── schema.sql      # 建表语句
├── tokenize.js     # ★ bigram 分词（纯函数，好测）
├── store.js        # SQLite 读写
├── retrieve.js     # 检索 + 排序
├── cluster.js      # 聚类 + 按来源人数加权
├── report.js       # Markdown 报告生成
└── index.test.js   # 测试
```

### 3.1 `tokenize.js`

```js
/** 中文 bigram + 单字；英文/数字整词。返回空格分隔的 token 串 */
export function tokenize(text) -> string

/** 判断是否含 CJK */
export function hasCJK(text) -> boolean
```

**要求**：
- 输入 `"他在准备考研"` → 输出应包含 `考研`、`准备`、`备考` 这些 bigram
- 输入 `"RTX 5070 显卡"` → 输出应包含 `rtx`、`5070`、`显卡`
- 空串/纯标点 → 返回 `''`
- **幂等**：同样输入永远同样输出

### 3.2 `ImpressionStore`（`index.js` 的主类）

```js
export class ImpressionStore {
  constructor({ dbPath = ':memory:', now = () => Date.now() })

  // ── 写入 ──
  /** 新增一条印象。★ 会校验 evidence 是原文子串 */
  addImpression(input, rawText) -> { id }

  /** 登记参与者（知情同意）。未登记的 source 会被 addImpression 拒绝 */
  addParticipant({ peerId, display, consentNote }) -> void

  /** 参与者退出：标记 + 删除其全部印象 */
  withdrawParticipant(peerId) -> { removed: number }

  // ── 读取 ──
  /** 关键词检索（bigram + FTS5 + bm25 排序） */
  search(query, { limit = 10, dimension, polarity } = {}) -> Impression[]

  /** 列出某来源的全部印象 */
  byPeer(peerId, { limit } = {}) -> Impression[]

  /** 统计 */
  stats() -> { total, active, peers, byDimension, byPolarity, byContext }

  // ── 画像 ──
  /** 聚类并生成画像结构（★ 按独立来源人数加权） */
  buildPersona({ minPeers = 1 } = {}) -> Persona

  /** 生成 Markdown 报告 */
  renderReport(persona) -> string

  /** 保存快照 */
  snapshot(persona, reportPath) -> { id }

  close() -> void
}
```

### 3.3 数据结构

```js
// addImpression 的输入
{
  sourcePeer: 'peer:A',            // 必填
  statement: '他觉得我做事很较真',   // 必填，且必须能独立读懂
  dimension: 'personality',         // 必填，必须 ∈ DIMENSIONS
  polarity: 'neutral',              // 必填
  evidence: '你这人就是太较真了',     // 必填，★ 必须是 rawText 的子串
  context: 'private_chat',          // 必填
  spontaneity: 'spontaneous',       // 可选，默认 'unknown'
  evidenceRef: 'msg:123',           // 可选
  saidAt: 1700000000000,            // 可选
  confidence: 0.9,                  // 可选，默认 1.0
  salience: 0.5,                    // 可选，默认 0.5
}

// buildPersona 的返回
{
  generatedAt: 1234567890,
  impressionCount: 42,
  peerCount: 5,
  clusters: [
    {
      label: '做事较真/认真',
      dimension: 'personality',
      polarity: 'neutral',
      peerCount: 3,          // ★ 独立来源人数
      memberCount: 7,        // 条目数
      peers: ['peer:A','peer:B','peer:C'],
      consistency: 1.0,      // 同向比例
      confidence: 'high',    // high(≥3人) | medium(2人) | single(1人)
      samples: [{ statement, evidence, sourcePeer }],
    },
  ],
  // 按 confidence 分级
  consensus: [...],          // ≥3 人、同向
  divergent: [...],          // 多人但方向冲突
  singles: [...],            // 仅 1 人
}
```

---

## 4. 硬性质量要求（**这几条是验收标准**）

| # | 要求 | 为什么 |
|---|---|---|
| **1** | ★ **`evidence` 必须代码校验是原文子串**，不通过就抛错/丢弃 | 防 LLM 编造引文。**课题结论拿不出出处就不可信** |
| **2** | ★ **聚类按「独立来源人数」加权，不按条目数** | 「1 人说 10 次」≠「10 人说 1 次」。这是这类课题最常见的错误 |
| **3** | **未登记同意的 source 拒绝写入** | 伦理要件 |
| **4** | `withdrawParticipant` 必须**真删除**该来源的全部印象 | 可撤回权 |
| **5** | 中文检索必须支持 **2 字词**（如「考研」） | 已实测：FTS5 trigram 对 2 字词静默失效 |
| **6** | 零第三方依赖 | 环境约束 |
| **7** | 所有时间用 **injectable `now()`**，便于测试 | 避免「时间相关逻辑测不了」 |

---

## 5. 测试要求（`index.test.js`）

必须覆盖以下用例（用 `node:test`）：

```
★ 红线用例（源自实测踩过的坑，必须进回归）
 1. 2 字中文词召回：「考研」能检索到含「他在准备考研」的条目
 2. evidence 溯源校验：evidence 不是原文子串 → 抛错
 3. 可控时钟：用注入的 now() 验证 saidAt/createdAt 正确
 4. 未同意来源：addImpression 前未 addParticipant → 抛错
 5. 撤回删除：withdrawParticipant 后 byPeer 返回空、search 检不到

常规用例
 6. tokenize 幂等 + 中文/英文/数字混合
 7. 聚类：3 人同向 → confidence='high'；1 人 → 'single'
 8. ★ 加权正确性：A 说 5 次 vs B 说 1 次 → peerCount 必须是 2，不是 6
 9. 极性冲突：2 人说好 1 人说坏 → 进 divergent
10. 报告渲染：包含每个聚类的来源人数与证据原文
11. stats 统计正确
12. 空库不崩
```

---

## 6. 交付要求

- 代码写到 `D:\dsh\微信桥接\src\memory\`
- 测试用 `node --test src/memory/` 可跑通，**全绿**
- 不要引入任何 `package.json` 依赖
- 顶部注释说明模块用途；关键决策处注明「为什么这么做」
- **不要写 `console.log` 之外的调试残留**
