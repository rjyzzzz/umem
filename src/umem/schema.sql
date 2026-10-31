-- schema.sql —— 统一记忆库
-- 用途：把各群聊/私聊的独立记忆合并成一个库，并按「人的权限 × 内容敏感度」分级访问。
-- 约束：Node.js >= 22，node:sqlite，零第三方依赖。
-- 中文检索：FTS5 + JS 侧 bigram 分词（见 ../memory/tokenize.js）。

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- ── 结构迁移记账 ──────────────────────────────────────────────────
-- 只增不改：每条迁移执行一次，记录 id 与时间。
-- 为什么需要：schema.sql 里的 CREATE ... IF NOT EXISTS 只能「建新表/建新索引」，
-- 无法表达「合并重复行 → 删旧索引 → 建新唯一索引」这类需要改数据的迁移。
CREATE TABLE IF NOT EXISTS schema_migration (
  id         TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

-- ── 迁移/修复报告（持久化）────────────────────────────────────────
-- 为什么单独建表：`store.migrationReports` 只在内存里，重启就丢；
-- 而 expiresPolicy、冲突数这些诊断信息需要在事后可查（尤其是「无字段冲突」的合并组，
-- 它们按设计不写 migration-merge 审计）。
-- signature 用于去重：同一 migration_id 连续两次运行结果完全相同时不再堆一条记录。
CREATE TABLE IF NOT EXISTS migration_report (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  migration_id       TEXT    NOT NULL,
  run_at             INTEGER NOT NULL,
  merged_groups      INTEGER NOT NULL DEFAULT 0,
  merged_rows        INTEGER NOT NULL DEFAULT 0,
  conflicts          INTEGER NOT NULL DEFAULT 0,
  permanent_sensitive INTEGER NOT NULL DEFAULT 0,
  expires_policies   TEXT    NOT NULL DEFAULT '{}',   -- JSON: {policy: count}
  detail             TEXT    NOT NULL DEFAULT '[]',   -- JSON: [{keptId,mergedIds,expiresPolicy,...}]
  signature          TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_migration_report_mid
  ON migration_report(migration_id, id);

-- ── 人：身份与权限 ────────────────────────────────────────────────
-- person_id 形如 'qq:1000000001' / 'name:某群友' / 'ai' / 'system'
CREATE TABLE IF NOT EXISTS person (
  person_id     TEXT PRIMARY KEY,
  display       TEXT,
  role          TEXT    NOT NULL DEFAULT 'member',   -- owner | member | stranger
  access_level  INTEGER NOT NULL DEFAULT 0,          -- 可读的最高敏感度 0..3
  note          TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  CHECK (role IN ('owner','member','stranger')),
  CHECK (access_level BETWEEN 0 AND 3)
);

-- ── 记忆条目 ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS memory (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  kind          TEXT    NOT NULL,                    -- topic|thought|impression|fact|event|note
  subject       TEXT    NOT NULL DEFAULT 'self',     -- 关于谁：'self' | person_id | 'name:xx'
  author        TEXT    NOT NULL,                    -- 谁产生的：person_id | 'ai' | 'system'
  text          TEXT    NOT NULL,                    -- 正文
  sensitivity   INTEGER NOT NULL DEFAULT 0,          -- 0 普通 1 隐私 2 机密 3 敏感
  origin_key    TEXT,                                -- 来源会话 key：private:xx / group:xx
  origin_kind   TEXT,                                -- private | group | manual | imported
  evidence      TEXT,                                -- 原文逐字片段（可选，不许改写）
  evidence_ref  TEXT,                                -- 原始出处（会话/消息 id）
  extra         TEXT,                                -- JSON：participants/pendingQuestion/motivation 等
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  last_used_at  INTEGER,
  expires_at    INTEGER,                             -- 给 pendingThought 之类设过期
  status        TEXT    NOT NULL DEFAULT 'active',   -- active | archived | deleted
  CHECK (kind IN ('topic','thought','impression','fact','event','note')),
  CHECK (sensitivity BETWEEN 0 AND 3),
  CHECK (status IN ('active','archived','deleted'))
);

CREATE INDEX IF NOT EXISTS idx_memory_subject     ON memory(subject, status);
CREATE INDEX IF NOT EXISTS idx_memory_author      ON memory(author);
CREATE INDEX IF NOT EXISTS idx_memory_kind        ON memory(kind, status);
CREATE INDEX IF NOT EXISTS idx_memory_origin      ON memory(origin_key);
CREATE INDEX IF NOT EXISTS idx_memory_expires     ON memory(expires_at);
-- ★ 唯一索引【不在这里定义】，由 store.js 的 _runMigrations() 创建：
--   语义键是 (kind, subject, text) WHERE status <> 'deleted'，
--   必须与 remember() 的去重查询完全一致，否则会出现
--   「应用层查不到 → 直接 INSERT → 撞唯一约束」的 500。
--   旧索引 uq_memory_origin_kind_text(origin_key, kind, text) 语义不同（不含 subject），
--   由迁移在合并重复行之后删除；否则「同一来源、同一正文、不同 subject」会被错挡。

-- ── 中文全文索引（contentless，数据由 memory 表管）──────────────
-- ★ contentless_delete=1 必须加：默认 contentless 表不支持 DELETE，
--   会导致「撤回/遗忘」无法真删数据（实测报 cannot DELETE from contentless fts5 table）。
--   需要 SQLite >= 3.43（本机 3.53.4）。
-- ★ 不用 trigram 分词器：实测对 1~2 字中文词静默返回 0 条。
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  text_tokens,
  content='',
  contentless_delete=1,
  tokenize='unicode61'
);

-- ── 审计：谁在何时以什么等级读了什么 ────────────────────────────
-- 分级访问要能事后追责，否则「权限」只是摆设。
CREATE TABLE IF NOT EXISTS audit (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      INTEGER NOT NULL,
  actor   TEXT    NOT NULL,   -- 以谁的身份
  action  TEXT    NOT NULL,   -- recall | about | write | update | forget | grant | person | affinity | affinity-switch
  target  TEXT,               -- 操作对象（记忆 id / person_id / 关键词）
  detail  TEXT                -- JSON 补充：命中数、被隐藏数等
);

CREATE INDEX IF NOT EXISTS idx_audit_at    ON audit(at);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit(actor, at);

-- ── 好感度 ────────────────────────────────────────────────────────
-- 粒度是【会话 × 人】：私聊里一个人只有一份，群里每个人各一份。
-- 为什么不是「一个会话一个值」：群里张三让你开心、李四惹你烦，
-- 揉成一个数会互相抵消，等于谁都没记住。
--
-- ★ 这里【不存上限】。上限由 person.role 现算（见 affinity.js 的 capForRole）——
--   存下来就会有「授权改了但上限没跟着变」的不一致，而且给了篡改面。
CREATE TABLE IF NOT EXISTS affinity (
  origin_key    TEXT    NOT NULL,              -- 会话 key：private:xx / group:xx
  person_id     TEXT    NOT NULL,              -- 'qq:<QQ号>'（与 person.person_id 对齐，不设外键）
  value         INTEGER NOT NULL DEFAULT 50,
  first_seen_at INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (origin_key, person_id),
  CHECK (value BETWEEN 0 AND 100)
);

CREATE INDEX IF NOT EXISTS idx_affinity_person ON affinity(person_id);
CREATE INDEX IF NOT EXISTS idx_affinity_origin ON affinity(origin_key, value DESC);

-- ── 好感度变更流水 ────────────────────────────────────────────────
-- 为什么单独一张表而不是只写 audit：audit 存的是「谁读了什么」，
-- 这里要能回答「这个值是怎么一步步变成现在的样子的」，
-- 包括【被夹掉了多少】—— proposed 与 applied 的差额就是被限幅吃掉的部分。
CREATE TABLE IF NOT EXISTS affinity_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL,
  origin_key TEXT    NOT NULL,
  person_id  TEXT    NOT NULL,
  before_v   INTEGER NOT NULL,
  after_v    INTEGER NOT NULL,
  proposed   INTEGER NOT NULL,                 -- 提案值（delta 或 absolute）
  applied    INTEGER NOT NULL,                 -- 实际落地的变化量
  cap        INTEGER NOT NULL,                 -- 当次生效的角色上限
  capped_by  TEXT,                             -- null | delta | daily | role | range
  reason     TEXT,                             -- AI 给的理由（人类可读）
  actor      TEXT    NOT NULL,                 -- 发起人：'ai' | person_id | 'system'
  source     TEXT    NOT NULL DEFAULT 'ai',    -- ai | owner | system
  CHECK (source IN ('ai','owner','system')),
  CHECK (capped_by IS NULL OR capped_by IN ('delta','daily','role','range'))
);

CREATE INDEX IF NOT EXISTS idx_affinity_log_scope ON affinity_log(origin_key, person_id, at);

-- ── 好感度开关 ────────────────────────────────────────────────────
-- 全局主开关一条 + 每个会话可单独覆盖（用户拍板：全局 + 每会话）。
-- 为什么放库里而不是 config.json：管理员要在运行期随时开关，
-- 不该为了关一个群去改文件、更不该重启桥接。改库即时生效且天然可审计。
-- scope 形如 'global' / 'origin:group:580750290'。
CREATE TABLE IF NOT EXISTS affinity_switch (
  scope      TEXT PRIMARY KEY,
  enabled    INTEGER NOT NULL,
  note       TEXT,
  updated_at INTEGER NOT NULL,
  CHECK (enabled IN (0,1))
);

-- ── 世界书（World Book / 关键词触发的设定注入）─────────────────────
-- 设计稿：D:\dsh\微信桥接\世界书设计稿.md（字段严格照抄 §3，v2 才用的字段也先建全，
-- 免得下次改表）。v1 只实现：匹配器 + activation_logic + constant + 预算裁剪 + 记账 + 渲染。
--
-- ★ 为什么放在 umem 而不是 bridge.js：条目表和检索天然属于记忆库这侧，
--   umem 已经有 FTS5 + 中文 bigram + 每实例独立库，直接复用；
--   而且 bridge.js 已经 9700 行，不该再撑大。

-- 3.1 分组（对应 CA 的"书"；可空，v1 不强制使用）
CREATE TABLE IF NOT EXISTS worldbook_book (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1, priority INTEGER NOT NULL DEFAULT 0,
  max_entries INTEGER, char_budget INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);

-- 3.2 条目
-- scope_json 形如 {"global":true} 或
--   {"groups":[],"sessions":[],"speakerIds":[],"blockGroups":[],"blockSessions":[]}
-- v1 只做「默认全局 + sessions 白名单 + blockSessions 黑名单」，
-- groups/speakerIds/blockGroups 字段留着给 v2。
CREATE TABLE IF NOT EXISTS worldbook_entry (
  id TEXT PRIMARY KEY,
  book_id TEXT,
  title TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  content TEXT NOT NULL,                     -- 命中后注入的正文
  primary_keywords TEXT NOT NULL DEFAULT '[]',   -- JSON 数组
  secondary_keywords TEXT NOT NULL DEFAULT '[]',
  activation_logic TEXT NOT NULL DEFAULT 'all_primary',
      -- all_primary | any_primary | any_primary_and_secondary | any
  constant INTEGER NOT NULL DEFAULT 0,       -- 常驻：不需要关键词
  recursive INTEGER NOT NULL DEFAULT 0,
  max_recursive_depth INTEGER NOT NULL DEFAULT 0,
  case_sensitive INTEGER NOT NULL DEFAULT 0,
  whole_word INTEGER NOT NULL DEFAULT 0,
  regex INTEGER NOT NULL DEFAULT 0,
  exclusive_group TEXT,
  allow_multiple_in_group INTEGER NOT NULL DEFAULT 0,
  priority INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  char_budget INTEGER,
  cooldown_turns INTEGER NOT NULL DEFAULT 0,
  min_activation_score INTEGER NOT NULL DEFAULT 0,
  scope_json TEXT NOT NULL DEFAULT '{}',
  tags TEXT NOT NULL DEFAULT '[]',
  notes TEXT DEFAULT '',
  source TEXT DEFAULT 'manual',              -- manual | import | card-split
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_worldbook_entry_book ON worldbook_entry(book_id, enabled);
CREATE INDEX IF NOT EXISTS idx_worldbook_entry_enabled ON worldbook_entry(enabled, priority DESC);

-- 3.3 检索索引
-- ★ 不用 trigram 分词器（实测对 1~2 字中文静默返回 0 条）；
--   沿用本项目既有做法：JS 侧 bigram 分词（../memory/tokenize.js）后写进普通 FTS5 列。
-- ★ 这里【不用 contentless】：contentless 表不支持 UPDATE，
--   而条目改标题/关键词必须重建索引，因此用普通 FTS5（带 contentless_delete=0 的默认行为）。
--   entry_id 用 UNINDEXED 存着，删/改时按它定位。
CREATE VIRTUAL TABLE IF NOT EXISTS worldbook_fts USING fts5(
  entry_id UNINDEXED, tokens, tokenize='unicode61'
);

-- 3.4 注入记账 + 冷却（对齐 CA 的 injected_world_book_entry_ids 与 cooldownTurns）
-- ★ 按会话记账、不跨会话共享（用户拍板）；所以主键是 (origin_key, entry_id)。
CREATE TABLE IF NOT EXISTS worldbook_injection (
  origin_key TEXT NOT NULL,                  -- 会话 key（group:xxx / private:xxx）
  entry_id TEXT NOT NULL,
  last_turn INTEGER NOT NULL,                -- 该会话的回合序号
  last_injected_at INTEGER NOT NULL,
  inject_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (origin_key, entry_id)
);

CREATE INDEX IF NOT EXISTS idx_worldbook_injection_origin ON worldbook_injection(origin_key);
