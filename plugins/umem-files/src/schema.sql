PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS file_object (
  sha256       BLOB PRIMARY KEY CHECK (length(sha256) = 32),
  storage_relpath TEXT NOT NULL UNIQUE,
  size_bytes   INTEGER NOT NULL CHECK (size_bytes >= 0),
  mime         TEXT NOT NULL,
  encrypted    INTEGER NOT NULL DEFAULT 0 CHECK (encrypted IN (0, 1)),
  key_id       TEXT,
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS file_document (
  id              TEXT PRIMARY KEY,
  object_sha256   BLOB NOT NULL REFERENCES file_object(sha256) ON DELETE RESTRICT,
  original_name   TEXT NOT NULL,
  mime            TEXT NOT NULL,
  owner_scope     TEXT NOT NULL DEFAULT 'default',
  sensitivity     INTEGER NOT NULL DEFAULT 3 CHECK (sensitivity BETWEEN 0 AND 3),
  status          TEXT NOT NULL DEFAULT 'received'
    CHECK (status IN ('received','processing','committed','rejected','failed','needs_review','deleted')),
  parser_profile  TEXT,
  retention_until INTEGER,
  metadata_json   TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json)),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  UNIQUE (object_sha256, owner_scope)
);

CREATE INDEX IF NOT EXISTS idx_file_document_status
  ON file_document(status, sensitivity, updated_at);
CREATE INDEX IF NOT EXISTS idx_file_document_owner
  ON file_document(owner_scope, status);
-- Retention is explicit (NULL means "no automatic purge"). The partial index
-- keeps purgeExpiredDocuments bounded without changing the documented status
-- values; a hard purge removes the row rather than adding another status.
CREATE INDEX IF NOT EXISTS idx_file_document_retention
  ON file_document(retention_until, status)
  WHERE retention_until IS NOT NULL;

CREATE TABLE IF NOT EXISTS file_artifact (
  id              TEXT PRIMARY KEY,
  document_id     TEXT NOT NULL REFERENCES file_document(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,
  version         INTEGER NOT NULL CHECK (version > 0),
  parser_name     TEXT NOT NULL,
  parser_version  TEXT NOT NULL,
  output_sha256   BLOB NOT NULL CHECK (length(output_sha256) = 32),
  storage_relpath TEXT NOT NULL UNIQUE,
  diagnostics_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(diagnostics_json)),
  created_at      INTEGER NOT NULL,
  UNIQUE (document_id, kind, version)
);

CREATE TABLE IF NOT EXISTS file_block (
  id              TEXT PRIMARY KEY,
  document_id     TEXT NOT NULL REFERENCES file_document(id) ON DELETE CASCADE,
  artifact_id     TEXT NOT NULL REFERENCES file_artifact(id) ON DELETE CASCADE,
  ordinal         INTEGER NOT NULL CHECK (ordinal >= 0),
  block_type      TEXT NOT NULL DEFAULT 'paragraph',
  text            TEXT NOT NULL,
  text_sha256     BLOB NOT NULL CHECK (length(text_sha256) = 32),
  locator_json    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(locator_json)),
  language        TEXT,
  ocr_confidence  REAL CHECK (ocr_confidence IS NULL OR (ocr_confidence >= 0 AND ocr_confidence <= 1)),
  metadata_json   TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json)),
  UNIQUE (artifact_id, ordinal)
);

CREATE INDEX IF NOT EXISTS idx_file_block_document
  ON file_block(document_id, ordinal);

CREATE TABLE IF NOT EXISTS file_chunk (
  id                TEXT PRIMARY KEY,
  document_id       TEXT NOT NULL REFERENCES file_document(id) ON DELETE CASCADE,
  artifact_id       TEXT NOT NULL REFERENCES file_artifact(id) ON DELETE CASCADE,
  ordinal           INTEGER NOT NULL CHECK (ordinal >= 0),
  text              TEXT NOT NULL,
  text_sha256       BLOB NOT NULL CHECK (length(text_sha256) = 32),
  token_count       INTEGER NOT NULL DEFAULT 0 CHECK (token_count >= 0),
  first_block       INTEGER NOT NULL CHECK (first_block >= 0),
  last_block        INTEGER NOT NULL CHECK (last_block >= first_block),
  locator_json      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(locator_json)),
  enrichment_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (enrichment_status IN ('pending','succeeded','failed','skipped','needs_review')),
  enrichment_json   TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(enrichment_json)),
  fts_rowid         INTEGER NOT NULL UNIQUE,
  created_at        INTEGER NOT NULL,
  UNIQUE (artifact_id, ordinal)
);

CREATE INDEX IF NOT EXISTS idx_file_chunk_document
  ON file_chunk(document_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_file_chunk_status
  ON file_chunk(enrichment_status, document_id);

-- Knowledge projection. These tables are derived only from a validated,
-- succeeded file_chunk.enrichment_json. Entities and relations are optional
-- per-chunk projections; there is no cross-document merge, conflict
-- resolution, or vector index.
CREATE TABLE IF NOT EXISTS file_knowledge_summary (
  chunk_id        TEXT PRIMARY KEY REFERENCES file_chunk(id) ON DELETE CASCADE,
  document_id     TEXT NOT NULL REFERENCES file_document(id) ON DELETE CASCADE,
  summary         TEXT NOT NULL,
  profile         TEXT,
  model           TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_file_knowledge_summary_document
  ON file_knowledge_summary(document_id);

CREATE TABLE IF NOT EXISTS file_knowledge_claim (
  id              TEXT PRIMARY KEY,
  document_id     TEXT NOT NULL REFERENCES file_document(id) ON DELETE CASCADE,
  chunk_id        TEXT NOT NULL REFERENCES file_chunk(id) ON DELETE CASCADE,
  ordinal         INTEGER NOT NULL CHECK (ordinal >= 0),
  claim_text      TEXT NOT NULL,
  evidence_text   TEXT NOT NULL,
  evidence_sha256 BLOB NOT NULL CHECK (length(evidence_sha256) = 32),
  confidence      REAL,
  locator_json    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(locator_json)),
  profile         TEXT,
  model           TEXT,
  status          TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','needs_review','withdrawn')),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_file_knowledge_claim_document
  ON file_knowledge_claim(document_id, status);
CREATE INDEX IF NOT EXISTS idx_file_knowledge_claim_chunk
  ON file_knowledge_claim(chunk_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_file_knowledge_claim_status
  ON file_knowledge_claim(status, document_id);

CREATE TABLE IF NOT EXISTS file_knowledge_tag (
  id              TEXT PRIMARY KEY,
  document_id     TEXT NOT NULL REFERENCES file_document(id) ON DELETE CASCADE,
  chunk_id        TEXT NOT NULL REFERENCES file_chunk(id) ON DELETE CASCADE,
  tag             TEXT NOT NULL,
  tag_normalized  TEXT NOT NULL,
  profile         TEXT,
  model           TEXT,
  created_at      INTEGER NOT NULL,
  UNIQUE (chunk_id, tag_normalized)
);

CREATE INDEX IF NOT EXISTS idx_file_knowledge_tag_document
  ON file_knowledge_tag(document_id);
CREATE INDEX IF NOT EXISTS idx_file_knowledge_tag_chunk
  ON file_knowledge_tag(chunk_id);
CREATE INDEX IF NOT EXISTS idx_file_knowledge_tag_normalized
  ON file_knowledge_tag(tag_normalized, document_id);

CREATE TABLE IF NOT EXISTS file_knowledge_entity (
  id              TEXT PRIMARY KEY,
  document_id     TEXT NOT NULL REFERENCES file_document(id) ON DELETE CASCADE,
  chunk_id        TEXT NOT NULL REFERENCES file_chunk(id) ON DELETE CASCADE,
  ordinal         INTEGER NOT NULL CHECK (ordinal >= 0),
  name            TEXT NOT NULL,
  name_normalized TEXT NOT NULL,
  entity_type     TEXT NOT NULL,
  evidence_text   TEXT NOT NULL,
  evidence_sha256 BLOB NOT NULL CHECK (length(evidence_sha256) = 32),
  confidence      REAL,
  locator_json    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(locator_json)),
  profile         TEXT,
  model           TEXT,
  status          TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','needs_review','withdrawn')),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_file_knowledge_entity_document
  ON file_knowledge_entity(document_id, status);
CREATE INDEX IF NOT EXISTS idx_file_knowledge_entity_chunk
  ON file_knowledge_entity(chunk_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_file_knowledge_entity_name
  ON file_knowledge_entity(name_normalized, document_id);
CREATE INDEX IF NOT EXISTS idx_file_knowledge_entity_status
  ON file_knowledge_entity(status, document_id);

CREATE TABLE IF NOT EXISTS file_knowledge_relation (
  id                   TEXT PRIMARY KEY,
  document_id          TEXT NOT NULL REFERENCES file_document(id) ON DELETE CASCADE,
  chunk_id             TEXT NOT NULL REFERENCES file_chunk(id) ON DELETE CASCADE,
  ordinal              INTEGER NOT NULL CHECK (ordinal >= 0),
  subject              TEXT NOT NULL,
  predicate            TEXT NOT NULL,
  object               TEXT NOT NULL,
  subject_normalized   TEXT NOT NULL,
  predicate_normalized TEXT NOT NULL,
  object_normalized    TEXT NOT NULL,
  evidence_text        TEXT NOT NULL,
  evidence_sha256      BLOB NOT NULL CHECK (length(evidence_sha256) = 32),
  confidence           REAL,
  locator_json         TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(locator_json)),
  profile              TEXT,
  model                TEXT,
  status               TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','needs_review','withdrawn')),
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_file_knowledge_relation_document
  ON file_knowledge_relation(document_id, status);
CREATE INDEX IF NOT EXISTS idx_file_knowledge_relation_chunk
  ON file_knowledge_relation(chunk_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_file_knowledge_relation_predicate
  ON file_knowledge_relation(predicate_normalized, document_id);
CREATE INDEX IF NOT EXISTS idx_file_knowledge_relation_status
  ON file_knowledge_relation(status, document_id);

-- Local, operator-managed query vocabulary. Synonym data is deliberately
-- separate from source documents and the FTS index: it only changes how a
-- caller's query is expanded at search time.
CREATE TABLE IF NOT EXISTS file_synonym_group (
  id          TEXT NOT NULL,
  owner_scope TEXT NOT NULL DEFAULT 'default',
  language    TEXT,
  domain      TEXT,
  status      TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','inactive')),
  version     INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (owner_scope, id)
);

CREATE INDEX IF NOT EXISTS idx_file_synonym_group_scope
  ON file_synonym_group(owner_scope, status, updated_at, id);
CREATE INDEX IF NOT EXISTS idx_file_synonym_group_domain
  ON file_synonym_group(owner_scope, domain, language, status);

CREATE TABLE IF NOT EXISTS file_synonym_term (
  id              TEXT PRIMARY KEY,
  group_id        TEXT NOT NULL,
  group_owner_scope TEXT NOT NULL,
  raw_term        TEXT NOT NULL,
  normalized_term TEXT NOT NULL,
  weight          REAL NOT NULL DEFAULT 0.5 CHECK (weight > 0 AND weight <= 1),
  ordinal         INTEGER NOT NULL CHECK (ordinal >= 0),
  created_at      INTEGER NOT NULL,
  UNIQUE (group_owner_scope, group_id, normalized_term),
  FOREIGN KEY (group_owner_scope, group_id)
    REFERENCES file_synonym_group(owner_scope, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_file_synonym_term_lookup
  ON file_synonym_term(normalized_term, group_id, ordinal);

CREATE VIRTUAL TABLE IF NOT EXISTS file_chunk_fts USING fts5(
  chunk_id UNINDEXED,
  indexed_text,
  content = '',
  contentless_delete = 1,
  contentless_unindexed = 1,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS file_job (
  id              TEXT PRIMARY KEY,
  document_id     TEXT NOT NULL REFERENCES file_document(id) ON DELETE CASCADE,
  stage           TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','blocked')),
  idempotency_key TEXT NOT NULL UNIQUE,
  attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  error_code      TEXT,
  error_json      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(error_json)),
  lease_until     INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_file_job_queue
  ON file_job(status, lease_until, created_at);

CREATE TABLE IF NOT EXISTS file_audit (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id   TEXT REFERENCES file_document(id) ON DELETE SET NULL,
  action        TEXT NOT NULL,
  actor         TEXT NOT NULL,
  outcome       TEXT NOT NULL,
  input_sha256  BLOB,
  output_sha256 BLOB,
  detail_json   TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)),
  created_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_file_audit_document
  ON file_audit(document_id, created_at);
