# QQ 消息采集与喂料 · 接口契约 v1

> 建立：2026-09-25 ｜ 状态：**冻结**
> 前置：印象记忆库（`../memory/`）+ 印象抽取管线（`../extract/`）均已完成
> 用途：外派给 OpenCode 实现

---

## 0. 已实测的环境事实（**别重复验证**）

| 事实 | 值 |
|---|---|
| OneBot HTTP | `http://127.0.0.1:3000`（`Authorization: Bearer <token>`） |
| OneBot WS | `ws://127.0.0.1:3001/?access_token=<token>` |
| token 来源 | onebot 配置文件的 `snowluma.accessToken`（路径可配置，见 §7） |
| 机器人自己 | `user_id=1540754935`, `nickname=大肥鱼` |
| 群 | 2 个：`971947530`（华沙条约总部指挥基地）、`580750290`（神秘小房间） |
| 好友 | 9 个（含 `2192326480` 凌蘭、`2673385107` rjyzzzz 等） |
| ★ **多 WS 客户端共存** | ✅ **已实测**：桥接已连接时，第二客户端仍能连上并收到 `message` 事件，**不会挤掉桥接** |
| ★ 协议 | OneBot **v11**（`get_version_info` 返回 `protocol_version: "v11"`） |
| `get_group_msg_history` / `get_friend_msg_history` | ✅ API 存在并返回正常结构，但**当前返回空**（SnowLuma 配置 `historySync.enabled=false`）⇒ **不要依赖它取历史** |
| ★ 沙箱约束 | `npm`/`node --test` 等会 spawn 子进程的用法会 **EPERM**；测试要**直接 `node xxx.test.js`** |

---

## 1. 技术约束

| 项 | 约束 |
|---|---|
| 运行时 | Node ≥ 22，**ESM** |
| 依赖 | **零第三方依赖**（只用 Node 内置 + 本项目 `../memory/`、`../extract/`） |
| 测试 | `node:test` + `node:assert`，**必须可离线**（WS/HTTP 要可注入桩） |
| 编码 | UTF-8 |

---

## 2. 模块结构

```
src/collect/
├── onebot.js        # OneBot 客户端（HTTP 调用 + WS 订阅），可注入桩
├── segments.js      # OneBot message 段数组 → 纯文本
├── store-log.js     # 消息落盘为 JSONL（追加写 + 轮转）
├── convert.js       # JSONL 记录 → extract 管线的 Message[]
├── run.js           # CLI：采集 / 抽取 两个子命令
└── collect.test.js  # 测试
```

---

## 3. `segments.js`

```js
/**
 * 把 OneBot v11 的 message 段数组转成纯文本。
 * @param {Array|string} message OneBot 的 message 字段（数组或 CQ 字符串）
 * @returns {string}
 */
export function segmentsToText(message) -> string
```

**必须处理的段类型**：

| type | 转成 |
|---|---|
| `text` | 原文本 |
| `at` | `@昵称`（`qq` 字段；若为 `all` 则 `@全体成员`） |
| `image` | `[图片]` |
| `face` | `[表情]` |
| `emoji` | `[表情]` |
| `record` | `[语音]` |
| `video` | `[视频]` |
| `file` | `[文件]` |
| `reply` | `[引用]` |
| `json` / `xml` | `[卡片]` |
| 未知类型 | `[未知消息]` |

**其他要求**：
- 输入是字符串时（CQ 码格式），把 `[CQ:xxx,...]` 替换成对应占位符；至少处理 `at`/`image`/`face`
- 多个段用空格或直接拼接都行，但**不要丢内容**
- 空数组/空串 → `''`

---

## 4. `store-log.js`

```js
/** 追加一条消息记录到 JSONL */
export function appendMessage(filePath, record) -> void

/** 读取 JSONL 全部记录（坏行跳过并计数） */
export function readMessages(filePath) -> { records: object[], badLines: number }

/** 按保留天数清理旧记录（返回清理后剩余条数） */
export function pruneByAge(filePath, retentionDays, nowMs) -> { kept: number, removed: number }
```

**记录结构**（`record`）：
```js
{
  ts: number,            // 消息时间（epoch ms）
  peer: string,          // 'group:<群号>' | 'private:<QQ号>'
  peerName: string,      // 群名 / 好友昵称
  senderId: string,      // 发送者 QQ 号
  senderName: string,    // 发送者显示名（群名片优先）
  self: boolean,         // 是否机器人自己发的
  text: string,          // segmentsToText 的结果
  messageId: number|string,
}
```

**要求**：
- **追加写**（`appendFileSync`），不要每次重写整个文件
- JSONL 一行一条；**不含换行**（`text` 里的换行要转义，JSON.stringify 天然处理）
- `readMessages` 遇到坏行**跳过并计数**，不抛错
- `pruneByAge`：按 `ts` 过滤，重写文件；`retentionDays <= 0` 表示不清理

---

## 5. `onebot.js`

```js
/**
 * 创建 OneBot 客户端。
 * @param {object} opts
 * @param {string} opts.httpUrl
 * @param {string} opts.wsUrl
 * @param {string} opts.accessToken
 * @returns {OneBotClient}
 */
export function createOneBotClient(opts) -> OneBotClient

/** 桩客户端：测试用，不连网络 */
export function createStubOneBot({ groups, friends, events }) -> OneBotClient
```

**OneBotClient 接口**：
```js
{
  start(): Promise<void>,              // 连 WS
  stop(): Promise<void>,
  onEvent(handler): void,              // (event) => void，收 OneBot 事件
  call(action, params): Promise<any>,  // HTTP API 调用
  getGroupList(): Promise<Array>,      // {group_id, group_name}
  getFriendList(): Promise<Array>,     // {user_id, nickname, remark}
  getSelfInfo(): Promise<{user_id, nickname}>,
}
```

**要求**：
- WS **自动重连**（指数退避，上限 30s），重连时 `onEvent` 仍有效
- HTTP 调用失败要抛错（带 action 名与状态码）
- **不要打印 accessToken**

---

## 6. `convert.js`

```js
/**
 * JSONL 记录 → extract 管线的 Message[] （按会话分组）
 * @param {object[]} records
 * @param {object} opts
 * @param {string} opts.peer  只要这个会话的记录（'group:xxx' | 'private:xxx'）
 * @param {string} opts.selfName 机器人自己的显示名（用于标记 role='self'）
 * @returns {Array<{ messages: Message[], sourcePeer: string, context: string }>}
 */
export function recordsToMessages(records, { peer, selfName }) -> Array
```

**Message 结构必须与 `../extract/segment.js` 的产物一致**：
```js
{ index, speaker, role: 'self'|'other'|'unknown', time, text, raw }
```

**映射规则**：
- `record.self === true` → `role='self'`
- 否则 `role='other'`
- `speaker = record.senderName`
- `time` = 把 `ts` 格式化成 `YYYY-MM-DD HH:MM:SS`（**用本地时区**）
- `raw` = `` `${senderName} ${timeText}\n${text}` ``（与 segment.js 的导出格式一致，供 evidence 溯源）
- `index` 从 0 递增
- **按 `ts` 升序**
- `context`：peer 以 `group:` 开头 → `'group'`；`private:` → `'private_chat'`

---

## 7. `run.js`（CLI）

```bash
node run.js collect [--minutes N]     # 采集 N 分钟（默认 30），落 JSONL
node run.js extract --peer <peer> [--out <md>]   # 从 JSONL 抽取印象并出报告
node run.js peers                     # 列出可用群/好友
node run.js stats                     # 显示 JSONL 里的记录统计
```

**配置（CLI 参数 > 环境变量 > 默认相对路径）**：

| 项 | CLI | 环境变量 | 默认 |
|---|---|---|---|
| onebot 配置 | `--configPath` / `--config` | `UMEM_CONFIG` | `qq-bridge/config.json` |
| 消息 JSONL | `--logPath` | `UMEM_LOG` | `state/qq-messages.jsonl` |
| 印象库 | `--dbPath` | `UMEM_DB` | `state/impressions.db` |
| 报告目录 | `--reportDir` | `UMEM_REPORT_DIR` | `state` |
| 机器人 QQ | `--selfId` | `UMEM_SELF_ID` | 从 `get_login_info` 取 |
| 机器人昵称 | `--selfName` | `UMEM_SELF_NAME` | 从 `get_login_info` 取 |

**要求**：
- 默认路径一律相对【当前工作目录】解析，启动时打印**绝对路径**；源码里不再写死 `D:/dsh/...`
  （换机器 / 容器 / Linux 都能跑；要沿用旧路径就设环境变量）。
- `collect` 启动时打印生效的 config / log / self 来源（**不含 token**）。
- **拿不到机器人自身 QQ 号时必须报错退出**，不得回退到某个写死的默认身份
  （否则 self 判定与印象来源会静默全错）。
- `extract` 用 `../extract/extract.js` 的 `extractImpressions`，LLM 用 `../extract/llm.js` 的 `createOpenCodeLlm`
- 报告输出到 `--out`（默认 `<reportDir>/report-<peer>.md`）
- **`collect` 期间要能 Ctrl+C 优雅退出**（关闭 WS 再退出）
- 所有日志**不要打印消息正文全文**（隐私）；只打条数与会话名；也不打印 accessToken

---

## 8. 测试要求（`collect.test.js`，用 `node:test`）

```
★ 红线
 1. segmentsToText 覆盖全部段类型（text/at/image/face/record/video/file/reply/json/未知）
 2. segmentsToText 处理 CQ 字符串形式
 3. appendMessage + readMessages 往返一致（中文/emoji/换行都不丢）
 4. readMessages 遇到坏行跳过并计数，不抛错
 5. pruneByAge 正确按天数清理
 6. ★ recordsToMessages 产出的 Message 结构齐全（index/speaker/role/time/text/raw）
 7. ★ recordsToMessages 的 raw 必须能作为 evidence 的溯源底本（即 raw 里包含 text）
 8. ★ self 记录 role='self'，非 self 记录 role='other'
 9. recordsToMessages 按 ts 升序
10. convert 后接 extract：桩 OneBot + 桩 LLM 跑通「记录 → Message[] → 抽取 → 入库」

常规
11. createStubOneBot 接口齐全（getGroupList/getFriendList/getSelfInfo/onEvent）
12. 空记录不崩
13. context 正确（group → 'group'，private → 'private_chat'）
```

---

## 9. 隐私与安全要求（**硬性**）

1. **只读**：本模块**绝不发送任何 QQ 消息**（不调用 `send_*`），只接收与读取
2. **不打印聊天正文**：日志只输出条数/会话名/长度
3. **保留期**：`pruneByAge` 默认 30 天，可配置
4. **白名单**：`collect` 支持 `--only <peer,peer>` 只采集指定会话（默认采集全部，但要在日志里明示）

---

## 10. 交付

- 代码写到 `D:\dsh\微信桥接\src\collect\`
- `node collect.test.js` 全绿（**不要用 `node --test`**，本沙箱会 EPERM）
- 零第三方依赖
- 关键决策写「为什么这么做」注释
