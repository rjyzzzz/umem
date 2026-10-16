-- 印象记忆库 SQLite schema
-- 用途：存储他人对自我的印象条目、参与者知情同意、画像快照
-- 约束：Node.js ≥ 22，使用 node:sqlite，零第三方依赖
-- 中文检索：FTS5 + JS 侧 bigram 分词，见 tokenize.js

-- 印象条目：别人对你的一句评价/观察
CREATE TABLE impression (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  source_peer   TEXT NOT NULL,      -- 谁说的（匿名 id，如 'peer:A'）
  target        TEXT NOT NULL DEFAULT 'self',  -- 关于谁
  statement     TEXT NOT NULL,      -- 印象正文（一句话，可独立读懂）
  dimension     TEXT NOT NULL,      -- 受控词表
  polarity      TEXT NOT NULL,      -- positive | negative | neutral | mixed
  evidence      TEXT NOT NULL,      -- 原文逐字片段（不许改写）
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

-- FTS5 索引（contentless，我们自己管数据）。
-- 中文 bigram 分词在 JS 侧完成，存进普通列；英文/数字整词直接小写后存入。
-- 不在这里用 trigram 分词器：实测对 1~2 字中文词静默返回 0 条。
-- ★ contentless_delete=1 必须加：默认 contentless 表不支持 DELETE，
--   会导致「参与者撤回」无法真删数据（实测报 cannot DELETE from contentless fts5 table）。
CREATE VIRTUAL TABLE impression_fts USING fts5(
  statement_tokens,     -- statement 的 bigram 化结果
  evidence_tokens,      -- evidence 的 bigram 化结果
  content='',           -- contentless：数据由 impression 表管
  contentless_delete=1, -- 允许 DELETE（SQLite >= 3.43；本机 3.53.4）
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
