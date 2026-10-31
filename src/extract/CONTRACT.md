# 印象抽取管线 · 接口契约 v1

> 建立：2026-09-25 ｜ 状态：**冻结，可作为实现依据**
> 前置：印象记忆库已完成（`../memory/`，12/12 测试通过）
> 用途：外派给 OpenCode 实现时的唯一接口定义

---

## 0. 技术约束（硬性）

| 项 | 约束 |
|---|---|
| 运行时 | **Node.js ≥ 22**，**ESM** |
| 依赖 | **零第三方依赖**（只用 Node 内置模块 + 本项目的 `../memory/`） |
| 测试 | `node:test` + `node:assert`（内置） |
| 测试可离线 | ★ **LLM 调用必须可注入**（测试传桩函数，不发网络请求） |
| 编码 | UTF-8 |

---

## 1. 模块结构

```
src/extract/
├── segment.js       # 对话文本 → 结构化消息（识别发言人）
├── filter.js        # 选出「可能含印象」的消息窗口
├── prompt.js        # 抽取 prompt 模板（纯字符串拼装，好测）
├── llm.js           # LLM 后端工厂（OpenCode / 桩）
├── evidence.js      # ★ evidence 校验与修复（核心安全机制）
├── extract.js       # 主流程编排
└── extract.test.js  # 测试
```

---

## 2. `segment.js`

```js
/**
 * 把聊天文本切成结构化消息。
 * @param {string} text 原始聊天记录文本
 * @param {object} opts
 * @param {string[]} opts.selfNames 代表「用户本人」的称呼（如 ['大肥鱼','我']）
 * @returns {Message[]}
 */
export function segment(text, { selfNames = [] } = {}) -> Message[]
```

**Message 结构**：
```js
{
  index: number,          // 顺序号，从 0 开始
  speaker: string|null,   // 发言人显示名（识别不出为 null）
  role: 'self'|'other'|'unknown',  // self=用户本人
  time: string|null,      // 时间戳原文（识别不出为 null）
  text: string,           // 消息正文（不含发言人名与时间）
  raw: string,            // 原始片段
}
```

**必须支持的常见格式**（QQ 导出的几种典型形态）：

| 格式样例 | 说明 |
|---|---|
| `张三 2026-09-25 12:00:00\n内容` | 导出 txt 常见：名字 + 时间，换行后正文 |
| `张三(12345678) 12:00:00\n内容` | 带 QQ 号 |
| `[12:00] 张三：内容` | 单行，方括号时间 |
| `张三：内容` | 最简单的单行冒号式 |
| `我：内容` / `对方：内容` | 手写对话 |
| 纯文本无发言人行 | `speaker=null, role='unknown'`，**不能丢** |

**要求**：
- 多行消息：正文可能跨多行，直到下一个「发言人行」为止
- 空行跳过，但要保留段落内的换行
- `selfNames` 命中 → `role='self'`；能识别出名字但不在 selfNames → `'other'`；识别不出 → `'unknown'`
- `selfNames` 比较要**忽略大小写与首尾空白**
- 输入为空/纯空白 → 返回 `[]`

---

## 3. `filter.js`

```js
/**
 * 从全部消息里挑出「可能含对目标人物评价」的窗口。
 * @param {Message[]} messages
 * @param {object} opts
 * @param {string[]} opts.selfNames
 * @param {number} opts.contextBefore 每个候选前带几条上下文（默认 2）
 * @param {number} opts.contextAfter  后带几条（默认 1）
 * @returns {Array<{ messages: Message[], reason: string }>}
 */
export function selectCandidates(messages, { selfNames = [], contextBefore = 2, contextAfter = 1 } = {}) -> Candidate[]
```

**候选判定规则**（命中任一即为候选，`reason` 记录命中原因）：
1. `role === 'other'` 且**整段对话里只有 2 个参与者**（1v1 私聊）⇒ 对方的评价天然指向用户
2. 消息文本**提到 selfNames**（如「@大肥鱼」「大肥鱼你这人…」）
3. 消息文本命中**评价线索词**（如「你这个人」「你总是」「你太」「你也太」「他这人」「她这人」「你从来」等）
4. 消息是**引用/回复**用户的消息（若 segment 能识别出 `→` 或「回复」标记）

**去重**：多个候选窗口重叠时应合并，避免同一段重复送给 LLM。

**要求**：
- 1v1 判定：消息里出现过的不同 `speaker`（role 非 unknown）恰好 2 个，且其中一个 role 是 self
- 不能漏掉「群里有人说用户」的情况
- 返回的窗口内消息按 index 升序、且不重复

---

## 4. `prompt.js`

```js
/** 构建抽取用的 system prompt */
export function buildSystemPrompt() -> string

/** 构建任务 prompt（含对话文本） */
export function buildExtractionPrompt(window, { targetName }) -> string

/** 从 LLM 返回的原始文本里稳健地取出 JSON 对象 */
export function parseLlmJson(raw) -> object   // 失败抛错
```

**`parseLlmJson` 必须处理**（LLM 输出不可控，这是重点）：
1. 被 ` ```json ... ``` ` 或 ` ``` ... ``` ` 包裹
2. JSON 前后有解释性文字 ⇒ 提取**第一个 `{` 到最后一个 `}`**
3. 尾随逗号（`{"a":1,}`）
4. 单引号包裹的 key/value（尽力而为）
5. 解析失败 → 抛 Error，消息里带上原始文本前 200 字符便于排查

**抽取 prompt 的关键约束**（必须写进 prompt 文本）：
- 只抽**他人**说的，不抽目标人物自己说的
- `evidence` **必须是从原文逐字复制的连续片段**，**不许改写、不许补字、不许用省略号**
- `dimension` 必须从固定 8 项里选
- 没有评价就返回 `{"impressions":[]}`
- **只输出 JSON**

**输出 JSON 形状**：
```json
{"impressions":[{
  "statement":"他认为目标人物做事很较真",
  "dimension":"personality",
  "polarity":"neutral",
  "evidence":"你这人就是太较真了",
  "confidence":0.9,
  "spontaneity":"spontaneous"
}]}
```

---

## 5. `evidence.js` ★ 核心安全机制

```js
/**
 * 校验并（尽力）修复 evidence，使其成为 rawText 的逐字子串。
 * @param {string} evidence LLM 给出的证据
 * @param {string} rawText  候选窗口的全部原文
 * @returns {{ok:true, evidence:string, repaired:boolean} | {ok:false, reason:string}}
 */
export function verifyEvidence(evidence, rawText) -> Result
```

**处理顺序**：

1. **精确匹配**：`rawText.includes(evidence)` ⇒ `{ok:true, repaired:false}`
2. **空白归一化匹配**：把两边的连续空白（含换行）都折叠成单个空格后再找
   - 找到 ⇒ 返回**归一化后位置对应的原文片段**（即从 rawText 里真实切出来的那段），`repaired:true`
3. **去引号/标点边缘**：去掉 evidence 首尾的引号、省略号、冒号等
4. **窗口模糊匹配**（零依赖实现）：
   - 以 `evidence` 长度 L 为窗口，在 `rawText` 上滑动
   - 相似度用**字符 bigram 重合率**或**最长公共子序列近似**
   - 取最高分；若 `score >= 0.8` ⇒ 返回该窗口的真实原文片段，`repaired:true`
   - 否则 `{ok:false, reason:'no-match', bestScore}`
5. **绝不返回非子串**：任何情况下返回的 `evidence` 都必须是 `rawText` 的真实切片

**必须的额外检查**：
- `evidence` 太短（< 4 字符）⇒ `{ok:false, reason:'too-short'}`（防模型给「你这人」这种无信息片段）
- `evidence` 为空/非字符串 ⇒ `{ok:false, reason:'empty'}`

---

## 6. `llm.js`

```js
/**
 * @typedef {(prompt:string, opts:{system:string}) => Promise<string>} LlmFn
 */

/** 用 OpenCode Go 的后端；测试不用它，生产用它 */
export function createOpenCodeLlm({
  model, keyPath, timeoutMs,
  enabled,          // 默认取 UMEM_LLM_ENABLED；默认 false，只有 1/true/on 才开启
  retentionPolicy,  // 开启时必填：{provider,endpointHost,retentionDays,trainingUse,approvedBy,policyId}
  auditEgress,      // 函数（旧 JSONL/回调，仅发送前）或 {beginAttempt,finishAttempt}（SQLite）
                    // 默认：UMEM_LLM_EGRESS_DB（SQLite 持久）> UMEM_LLM_EGRESS_LOG（JSONL）> 不审计
                    // 开启外联时“不审计”会被拒绝（LLM_EGRESS_SINK_REQUIRED）
  allowUnverifiedAudit, // 显式允许 JSONL/回调等非持久 sink，仅开发测试；
                        // 默认取 UMEM_LLM_EGRESS_ALLOW_JSONL（默认 false）
  maxInputChars,    // 默认取 UMEM_LLM_MAX_INPUT_CHARS（默认 100000）
  maxResponseBytes, // 默认取 UMEM_LLM_MAX_RESPONSE_BYTES（默认 1 MiB）
  maxRetries = 2,
  retryDelayMs = 1000,
  endpoint,         // 默认取 UMEM_LLM_ENDPOINT
} = {}) -> LlmFn

/** 桩：返回固定响应，供测试与烟测 */
export function createStubLlm(responses) -> LlmFn
```

**`createOpenCodeLlm` 要求**：
- **默认关闭（`off`）**：未显式开启时不读 key、不建连接，直接抛 `LLM_DISABLED`。
- **开启前提**：必须提供完整 `retentionPolicy`；缺失/非法在创建阶段就失败
  （`LLM_RETENTION_POLICY_MISSING` / `LLM_RETENTION_POLICY_INVALID`）。
- **endpoint 审批**：`new URL(endpoint).hostname` 必须与 `retentionPolicy.endpointHost` 精确匹配，
  否则 `LLM_ENDPOINT_NOT_APPROVED`（创建与每次发送前都检查）。
- **发送白名单**：请求体只有 `model / messages[role,content] / temperature`；
  由 `src/shared/egress/index.js:buildLlmPayload()` 构造，调用方扩展字段不会出境。
- **持久审计是开启前提（P8 fail-closed）**：`enabled` 为真时，如果没有任何可验证的
  持久 llm_egress sink（至少 `UMEM_LLM_EGRESS_DB`，或调用方显式传入
  `{beginAttempt,finishAttempt}` 持久 sink 对象），**创建客户端即失败**并返回稳定错误码
  `LLM_EGRESS_SINK_REQUIRED`；0 次网络请求、不读 key。发送函数入口还有一次防御性检查。
- **llm_egress 审计（发送前 + 结果回填）**：每次尝试发送前必须先成功写审计
  `{policyId,policyHash,inputSha256,attempt,endpointHost}`；审计抛错则阻止发送
  （`LLM_EGRESS_BLOCKED`），不记录正文。
  - `UMEM_LLM_EGRESS_DB`：独立 SQLite 库（不是 umem 主库，不改 canonical schema）。
    发送前 INSERT `outcome='attempt'`，发送结束 UPDATE 为
    `success / failure / retry`，并写 `error_code / error_summary`（只写状态分类，不写供应商正文）；
    INSERT 失败 → 0 次网络请求；结果 UPDATE 失败同样按 `LLM_EGRESS_BLOCKED` 中止。
  - `UMEM_LLM_EGRESS_LOG`：JSONL，只在发送前追加一行；**不可验证**，仅开发测试可用，
    必须同时显式设置 `UMEM_LLM_EGRESS_ALLOW_JSONL=1`，否则同样
    `LLM_EGRESS_SINK_REQUIRED`。旧式函数回调同此限制。
  - 测试断言：无持久审计创建失败且 0 请求；成功/重试/失败各产生对应行；
    SQLite 文件不包含 prompt/system/响应正文。
- 直接 `fetch` OpenCode Go 的 OpenAI 兼容端点（**不要 spawn 子进程**，沙箱下会 EPERM）
- base: `https://opencode.ai/zen/go/v1/chat/completions`（可用 `UMEM_LLM_ENDPOINT` 覆盖）
- 从 `keyPath`（默认优先 `UMEM_LLM_KEY_FILE`，兼容 `OPENCODE_GO_KEY_FILE`，再查找
  `<workspace>/.secrets/opencode-go.key`）读 key，**永远不要打印 key**
- 带 `x-opencode-session` 与 `user-agent: dsh-agent/1.0` 头（合规要求）
- **重试只针对可恢复错误**：429 / 5xx / 明确的网络错误（fetch 失败、连接重置、超时）。
  4xx（含 401/403）、非法 JSON、空 content、响应超限**一律不重试**，直接失败。
- **no-egress 测试**：`tests/setup.mjs` 运行时拦截非 loopback host，`scripts/egress-guard.mjs`
  静态扫描；`npm test` 不包含真实模型探针。
- 重试次数 `maxRetries`（默认 2，即最多 3 次），指数退避
- **响应体上限**：先看 `Content-Length`，再按实际累计字节数兜底（默认 1 MiB），超限拒绝解析
- **输入上限**：`prompt.length > maxInputChars` 直接拒绝发送（不截断——截断会破坏 evidence 溯源）
- 返回 `choices[0].message.content`；若该字段为空但有 `reasoning_content`，**抛错而不是拿 reasoning**（教训：kimi 系会把内容写进 reasoning，导致 JSON 解析失败）
- 错误信息不得包含 key 或完整用户内容；HTTP 错误只给**状态码 + 响应字节数 + 重试信息**，
  **绝不回显供应商错误正文**（错误体可能包含用户 prompt / 聊天内容）。

### 6.1 真实 LLM 探针（`_real_llm_test.mjs`）不是离线测试

- 它会联网、把 `fixtures/sample-chat.txt` 的样本发送给外部模型并消耗额度；
- **默认跳过**：直接执行时若未设置 `UMEM_REAL_LLM=1`，打印 skip 并以退出码 0 结束；
- 常规测试只跑 `*.test.js`（`npm test` → `scripts/run-tests.mjs` 白名单），**不包含**该探针；
- 需要真实模型验证时显式执行：`UMEM_REAL_LLM=1 npm run test:real-llm`。

---

## 7. `extract.js`（主流程）

```js
/**
 * @param {Message[]} messages
 * @param {object} opts
 * @param {LlmFn}  opts.llm            ★ 必填，可注入
 * @param {string} opts.targetName     目标人物的称呼（用于 prompt）
 * @param {string[]} opts.selfNames
 * @param {object} opts.store          ImpressionStore 实例（可选；给了就写库）
 * @param {string} opts.sourcePeer     这些印象的来源标识（如 'peer:A'）
 * @param {string} opts.context        'private_chat' | 'group' | 'user_reported'
 * @returns {Promise<ExtractResult>}
 */
export async function extractImpressions(messages, opts) -> ExtractResult
```

**ExtractResult**：
```js
{
  candidates: number,      // 候选窗口数
  llmCalls: number,        // 实际调用 LLM 次数
  extracted: number,       // LLM 返回的原始条数
  accepted: number,        // 通过校验并入库的条数
  rejected: Array<{impression:object, reason:string}>,  // 被拒的（**必须返回，便于审计**）
  repaired: number,        // evidence 被修复过的条数
  stored: number[],        // 入库返回的 id
  errors: string[],        // LLM 调用异常等
  // ★ 归属无法安全确定的条目：不落库，交给人/上游确认
  needsConfirmation: Array<{
    impression: object,
    evidence: string,
    reason: 'ambiguous-owner' | 'cross-message-evidence' | 'empty-evidence',
    candidates: Array<{index:number|null, messageId:string|number|null, speaker:string|null}>,
  }>,
}
```

**流程**：
```
messages
  → selectCandidates()            得到候选窗口
  → 每个窗口：buildExtractionPrompt() → llm() → parseLlmJson()
  → 每条印象：
      ① 字段校验（dimension ∈ 8 项、polarity ∈ 4 项、statement 非空）
      ② verifyEvidence(evidence, 窗口原文)   ★ 不通过 → 进 rejected，**不入库**
      ③ 归属解析 resolveOwner()：
           - 唯一命中 → 该消息的 speaker 即来源
           - 多条消息都含同一片段 → 只有当模型给的 messageIndex 指向的消息
             确实在候选集里（= 用 evidence 验证过这个 id）才采信；否则进 needsConfirmation
           - 一条都不命中（证据跨了两条消息的拼接边界）→ 进 needsConfirmation
      ④ 若给了 store：先确认来源已登记，再 addImpression()，
         evidenceRef 优先用原始 messageId，saidAt 优先用 Message.ts（epoch）
  → 汇总 ExtractResult
```

**要求**：
- **单个窗口失败不能中断整体**（try/catch 包住每个窗口，错误进 `errors`）
- **被拒的条目必须带原因返回**，不能静默丢弃
- `evidence` 入库时用**修复后的真实切片**
- **重复片段绝不静默归属**：多条消息都包含同一 evidence 时，取「第一条」是错误行为；
  必须走 `needsConfirmation` 或由可验证的 `messageIndex` 定夺
- **模糊修复不自动落库**：只有精确匹配与空白归一化匹配（`repaired=true` 且无 `fuzzy`）可直接入库；
  相似度 ≥ 0.8 的模糊修复（`verifyEvidence` 返回 `fuzzy:true` + `score`）必须进
  `needsConfirmation`（`reason='fuzzy-evidence'`），绝不把改写内容洗成原文证据
- **模型给的 `messageIndex` 不可直接信任**：必须验证该条消息确实包含这段 evidence，
  验证不过就当作没给
- **时间只用 epoch**：`Message.ts` 是唯一真相；`parseTimeHint()` 只用于没有 ts 的历史数据，
  且时区口径必须与 `collect/convert.js` 的 `formatTimestamp()` 一致（本地时区）
- 不做任何网络请求（除 `llm`）

---

## 8. 测试要求（`extract.test.js`，用 `node:test`）

```
★ 红线用例
 1. evidence 精确匹配 → ok, repaired=false
 2. evidence 只差空白/换行 → 修复成功，且返回的是 rawText 的真实切片
 3. evidence 被改写（差几个字）→ 模糊匹配修复成功（score≥0.8），返回值仍是真实切片
 4. evidence 完全不存在 → ok=false，且 reason 明确
 5. evidence 过短（<4 字符）→ ok=false, reason='too-short'
 6. ★ **修复后返回的 evidence 必须能在 rawText 里找到**（对用例 2/3 显式断言）
 7. 抽取主流程：桩 LLM 返回 1 条合法 + 1 条 evidence 不存在 → accepted=1, rejected 长度 1
 8. 桩 LLM 返回非法 JSON → 进 errors，不抛到调用方
 9. 桩 LLM 返回 dimension 不在词表 → 该条进 rejected

常规用例
10. segment：5 种格式各解析正确（发言人/时间/正文/role）
11. segment：多行正文不被截断
12. segment：selfNames 命中 → role='self'
13. filter：1v1 私聊里对方的消息成为候选
14. filter：群里提到 selfNames 的消息成为候选
15. filter：重叠候选窗口被合并
16. parseLlmJson：处理 ```json 包裹 / 前后有文字 / 尾随逗号
17. 空输入不崩
```

---

## 9. 交付

- 代码写到 `D:\dsh\微信桥接\src\extract\`
- `node extract.test.js` 全绿（**注意：不要用 `node --test`，本沙箱会 EPERM**）
- 零第三方依赖
- 关键决策处写「为什么这么做」的注释
