import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync, renameSync, existsSync, unlinkSync } from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { applySchema, assertCapabilities, openDatabase } from './db.js';
import { chunkBlocks, indexTokens } from './chunk.js';
import { createDefaultParserRegistry, detectMime, validateParserResult } from './parsers.js';
import { canonicalJson, normalizeText, sha256Bytes, textHash } from './normalize.js';
import { summarizeEnrichment } from './observability.js';
import { validateKnowledgeEntities, validateKnowledgeRelations } from './qwen.js';

const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const DEFAULT_JOB_LEASE_MS = 30_000;
const JOB_STATUSES = new Set(['queued', 'running', 'succeeded', 'failed', 'blocked']);
const KNOWLEDGE_STATUSES = new Set(['active', 'needs_review', 'withdrawn']);
const ACTIVE_CONTENT_EXTENSIONS = new Set(['.docm', '.pptm', '.potm', '.xlsm', '.dotm', '.xltm', '.xlam', '.ppsm']);
const ARCHIVE_EXTENSIONS = new Set(['.zip', '.7z', '.rar', '.tar', '.gz', '.tgz']);
const DEFAULT_PURGE_LIMIT = 100;
const MAX_PURGE_LIMIT = 1000;
const MAX_PURGE_ACTOR_CHARS = 200;
const MAX_PURGE_REASON_CHARS = 500;
const MAX_SYNONYM_TERM_CHARS = 256;
const MAX_SYNONYM_LABEL_CHARS = 128;
const MAX_SYNONYM_SCOPE_CHARS = 200;
const DEFAULT_SYNONYM_WEIGHT = 0.5;
const DEFAULT_SYNONYM_GROUP_LIMIT = 20;
const DEFAULT_SYNONYM_TERM_LIMIT = 50;
const MAX_SYNONYM_GROUP_LIMIT = 100;
const MAX_SYNONYM_TERM_LIMIT = 200;
const SYNONYM_STATUSES = new Set(['active', 'inactive']);
const ARTIFACT_KIND = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const KNOWLEDGE_TABLES = [
  'file_knowledge_summary',
  'file_knowledge_claim',
  'file_knowledge_tag',
  'file_knowledge_entity',
  'file_knowledge_relation',
];

function nowMs() { return Date.now(); }

function lifecycleError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function documentNotFoundError(documentId) {
  return lifecycleError('DOCUMENT_NOT_FOUND', `unknown document: ${documentId}`);
}

function ownerScopeRequiredError(operation) {
  return lifecycleError(
    'OWNER_SCOPE_REQUIRED',
    `${operation} requires an explicit ownerScope when requireOwnerScope is enabled`,
  );
}

function normalizeAuditLabel(value, name, { fallback = null, maxChars }) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return fallback;
  if (trimmed.length > maxChars) {
    throw new TypeError(`${name} must be at most ${maxChars} characters`);
  }
  return trimmed;
}

function normalizePurgeLimit(limit) {
  if (limit === undefined) return DEFAULT_PURGE_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new TypeError('limit must be a positive integer');
  }
  return Math.min(limit, MAX_PURGE_LIMIT);
}

function normalizeArtifactKind(value) {
  const kind = value ?? 'normalized';
  if (typeof kind !== 'string' || !ARTIFACT_KIND.test(kind)) {
    throw new TypeError('artifact kind must be a safe identifier');
  }
  return kind;
}

function jobStateError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function assertJobText(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

function safeJson(value) {
  return canonicalJson(value ?? {});
}

function normalizeBytes(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new TypeError('bytes must be a Buffer or Uint8Array');
}

function normalizeSensitivity(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > 3) return 3;
  return number;
}

function synonymError(code, message) {
  return lifecycleError(code, message);
}

function assertSafeSynonymText(value, name, maxChars) {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`);
  const normalized = value.normalize('NFC').trim();
  if ([...normalized].length === 0) {
    throw synonymError('SYNONYM_TERM_EMPTY', `${name} must not be empty`);
  }
  if ([...normalized].length > maxChars) {
    throw synonymError('SYNONYM_TERM_TOO_LONG', `${name} must be at most ${maxChars} characters`);
  }
  // Do not silently strip controls: callers must fix the configuration.
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(normalized)) {
    throw synonymError('SYNONYM_TEXT_UNSAFE', `${name} contains a control character`);
  }
  if (/<\/?script\b|javascript\s*:|data\s*:/iu.test(normalized)) {
    throw synonymError('SYNONYM_TEXT_UNSAFE', `${name} contains script-like content`);
  }
  if (/(?:https?:|ftp:|file:|\\\\|\/\/|www\.)/iu.test(normalized)) {
    throw synonymError('SYNONYM_TEXT_UNSAFE', `${name} contains an external URL`);
  }
  // These characters are FTS5 syntax or SQL-ish delimiters. Terms are later
  // tokenized and quoted, but rejecting them at registration makes the local
  // vocabulary auditable and prevents surprising operator-like entries.
  if (/["'()*:^{}\[\]|;<>~=]/u.test(normalized)) {
    throw synonymError('SYNONYM_TEXT_UNSAFE', `${name} contains a reserved search character`);
  }
  return normalized;
}

function normalizeSynonymTerm(value, name = 'term') {
  const raw = assertSafeSynonymText(value, name, MAX_SYNONYM_TERM_CHARS);
  const normalized = normalizeKnowledgeName(raw).replace(/\s+/gu, ' ');
  if (normalized.length === 0) {
    throw synonymError('SYNONYM_TERM_EMPTY', `${name} must contain searchable text`);
  }
  if (indexTokens(normalized).trim().length === 0) {
    throw synonymError('SYNONYM_TERM_UNSEARCHABLE', `${name} must contain searchable text`);
  }
  return { raw, normalized };
}

function normalizeSynonymLabel(value, name, maxChars = MAX_SYNONYM_LABEL_CHARS) {
  if (value === undefined || value === null || value === '') return null;
  return assertSafeSynonymText(value, name, maxChars).replace(/\s+/gu, ' ');
}

function normalizeSynonymWeight(value, fallback = DEFAULT_SYNONYM_WEIGHT) {
  const number = value === undefined || value === null ? fallback : Number(value);
  if (!Number.isFinite(number) || number <= 0 || number > 1) {
    throw new TypeError('synonym weight must be a finite number in (0, 1]');
  }
  return number;
}

function normalizeSynonymLimit(value, fallback, maximum, name) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) throw new TypeError(`${name} must be a positive integer`);
  return Math.min(value, maximum);
}

function normalizeSynonymOwnerScope(value, { requireOwnerScope = false, operation = 'synonym query' } = {}) {
  if (requireOwnerScope) {
    if (typeof value !== 'string' || value.trim() === '') throw ownerScopeRequiredError(operation);
  }
  const scope = value === undefined || value === null || value === '' ? 'default' : value;
  if (typeof scope !== 'string') throw new TypeError('ownerScope must be a string');
  const normalized = scope.normalize('NFC').trim();
  if (normalized.length === 0) throw ownerScopeRequiredError(operation);
  if ([...normalized].length > MAX_SYNONYM_SCOPE_CHARS) {
    throw synonymError('SYNONYM_SCOPE_TOO_LONG', `ownerScope must be at most ${MAX_SYNONYM_SCOPE_CHARS} characters`);
  }
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(normalized)) {
    throw synonymError('SYNONYM_TEXT_UNSAFE', 'ownerScope contains a control character');
  }
  return normalized;
}

function queryTermMatches(query, normalizedTerm) {
  if (normalizedTerm.length === 0) return false;
  if (/[\u3400-\u9fff\uf900-\ufaff]/u.test(normalizedTerm)) return query.includes(normalizedTerm);
  const escaped = normalizedTerm.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escaped}(?:$|[^\\p{L}\\p{N}_])`, 'u').test(query);
}

function quoteFtsTokens(value) {
  return indexTokens(value)
    .split(/\s+/u)
    .filter(Boolean)
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(' OR ');
}

function normalizeSynonymGroupId(value) {
  if (value === undefined || value === null || value === '') return randomUUID();
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)) {
    throw synonymError('SYNONYM_GROUP_ID_INVALID', 'groupId must be a safe identifier');
  }
  return value;
}

function normalizeRequiredSynonymGroupId(value) {
  if (value === undefined || value === null || value === '') {
    throw synonymError('SYNONYM_GROUP_ID_INVALID', 'groupId is required');
  }
  return normalizeSynonymGroupId(value);
}

function normalizeSynonymTermsInput(input) {
  let values = input.terms ?? input.synonyms ?? input.words;
  if (values === undefined && input.aliases !== undefined) {
    values = input.aliases;
  }
  if (!Array.isArray(values)) throw new TypeError('terms must be an array');
  if (input.canonical !== undefined || input.originalTerm !== undefined) {
    values = [input.canonical ?? input.originalTerm, ...values];
  }
  const seen = new Map();
  for (let ordinal = 0; ordinal < values.length; ordinal += 1) {
    const item = values[ordinal];
    const raw = typeof item === 'string'
      ? item
      : item && typeof item === 'object'
        ? (item.term ?? item.rawTerm ?? item.value)
        : undefined;
    const { raw: rawTerm, normalized } = normalizeSynonymTerm(raw, `terms[${ordinal}]`);
    const weight = normalizeSynonymWeight(
      typeof item === 'object' && item !== null ? item.weight : input.weight,
    );
    const previous = seen.get(normalized);
    if (!previous || weight > previous.weight) {
      seen.set(normalized, {
        rawTerm: previous?.rawTerm ?? rawTerm,
        normalized,
        weight,
        ordinal: previous?.ordinal ?? ordinal,
      });
    }
  }
  const terms = [...seen.values()].sort((a, b) => a.ordinal - b.ordinal || a.normalized.localeCompare(b.normalized));
  if (terms.length < 2) throw synonymError('SYNONYM_GROUP_TOO_SMALL', 'a synonym group needs at least two unique terms');
  return terms.map((term, ordinal) => ({ ...term, ordinal }));
}

/**
 * Deterministic knowledge key used by `name_normalized`, `subject_normalized`,
 * `predicate_normalized`, `object_normalized`, and `tag_normalized`.
 * The original value is always stored verbatim; this key applies Unicode NFC,
 * trims surrounding whitespace, and case-folds. JavaScript has no direct full
 * case-fold API, so the standard upper-then-lower round trip is used (for
 * example `Straße` -> `strasse`, `ς` -> `σ`).
 */
export function normalizeKnowledgeName(value) {
  return String(value ?? '')
    .normalize('NFC')
    .trim()
    .replace(/\u1e9e/g, '\u00df')
    .toUpperCase()
    .toLowerCase()
    .normalize('NFC');
}

/** Tag key alias kept for existing callers. */
export function normalizeKnowledgeTag(value) {
  return normalizeKnowledgeName(value);
}

function optionalProfileString(value, name) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`);
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Accept the legacy string profile form as well as `{ profile|name, model }`.
 * A separate `model` option always wins over the model embedded in `profile`.
 */
function normalizeKnowledgeProfile(profile, model) {
  let profileValue = null;
  let modelValue = null;
  if (typeof profile === 'string') {
    profileValue = profile;
  } else if (profile && typeof profile === 'object' && !Array.isArray(profile)) {
    profileValue = profile.profile ?? profile.name ?? null;
    modelValue = profile.model ?? null;
  } else if (profile !== undefined && profile !== null) {
    throw new TypeError('profile must be a string or an object');
  }
  if (model !== undefined && model !== null) modelValue = model;
  return {
    profile: optionalProfileString(profileValue, 'profile'),
    model: optionalProfileString(modelValue, 'model'),
  };
}

function normalizeKnowledgeConfidence(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * Convert a stored enrichment value into the minimal P0 knowledge projection.
 * A malformed fact or an evidence value that is not an exact source substring
 * invalidates the whole projection: nothing derived from an unverified result
 * reaches the knowledge tables. Missing facts/tags are tolerated because
 * `updateEnrichment` is also a public status API used by observability tests;
 * the normal enrich handler always supplies a validated object.
 */
function buildKnowledgeProjection(enrichment, chunk) {
  const empty = { valid: false, summary: '', tags: [], claims: [], entities: [], relations: [] };
  if (!enrichment || typeof enrichment !== 'object' || Array.isArray(enrichment)) return empty;

  const summary = typeof enrichment.summary === 'string' ? enrichment.summary : '';
  const rawTags = enrichment.tags === undefined ? [] : enrichment.tags;
  if (!Array.isArray(rawTags)) return empty;
  const tags = [];
  const seenTags = new Set();
  for (const rawTag of rawTags) {
    if (typeof rawTag !== 'string') continue;
    const tagNormalized = normalizeKnowledgeTag(rawTag);
    if (tagNormalized.length === 0 || seenTags.has(tagNormalized)) continue;
    seenTags.add(tagNormalized);
    tags.push({ tag: rawTag, tagNormalized });
  }

  const rawFacts = enrichment.facts === undefined ? [] : enrichment.facts;
  if (!Array.isArray(rawFacts)) return empty;
  const claims = [];
  for (let ordinal = 0; ordinal < rawFacts.length; ordinal += 1) {
    const fact = rawFacts[ordinal];
    if (!fact || typeof fact.text !== 'string' || typeof fact.evidence !== 'string') return empty;
    if (fact.evidence.length < 4 || !chunk.text.includes(fact.evidence)) return empty;
    claims.push({
      ordinal,
      claimText: fact.text,
      evidenceText: fact.evidence,
      evidenceSha256: textHash(fact.evidence),
      confidence: normalizeKnowledgeConfidence(fact.confidence),
    });
  }

  // Entities and relations are optional. When present they are validated with
  // the same rules as the Qwen adapter, and any unsafe item invalidates the
  // whole projection so unverified/unsafe structured data never reaches SQLite.
  let entities;
  let relations;
  try {
    entities = Object.hasOwn(enrichment, 'entities')
      ? validateKnowledgeEntities(enrichment.entities, chunk.text)
      : [];
    relations = Object.hasOwn(enrichment, 'relations')
      ? validateKnowledgeRelations(enrichment.relations, chunk.text)
      : [];
  } catch {
    return empty;
  }

  return { valid: true, summary, tags, claims, entities, relations };
}

function knowledgeRowView(row) {
  return {
    ...row,
    evidence_sha256: row.evidence_sha256 == null
      ? null
      : Buffer.from(row.evidence_sha256).toString('hex'),
    locator: JSON.parse(row.locator_json),
  };
}

function boundedKnowledgeLimit(limit) {
  return Math.max(1, Math.min(1000, Number(limit) || 100));
}

function normalizeBlocks(blocks) {
  if (!Array.isArray(blocks)) throw new Error('parser result must contain blocks[]');
  return blocks.map((block, ordinal) => {
    if (!block || typeof block.text !== 'string') throw new Error(`block ${ordinal} has no text`);
    return {
      ordinal: Number.isInteger(block.ordinal) ? block.ordinal : ordinal,
      blockType: block.blockType ?? 'paragraph',
      text: normalizeText(block.text),
      locator: block.locator ?? {},
      language: block.language ?? null,
      ocrConfidence: block.ocrConfidence ?? null,
      metadata: block.metadata ?? {},
    };
  }).filter((block) => block.text.length > 0);
}

export class FileStore {
  constructor({
    dbPath = ':memory:',
    storageRoot,
    maxBytes = DEFAULT_MAX_BYTES,
    now = nowMs,
    requireOwnerScope = false,
  } = {}) {
    // A delivery layout commonly points at `state/umem-files.db` before that
    // directory exists. Create the parent only; the database file itself is
    // still owned and opened by node:sqlite.
    if (typeof requireOwnerScope !== 'boolean') {
      throw new TypeError('requireOwnerScope must be a boolean');
    }
    if (typeof dbPath === 'string' && dbPath !== ':memory:') {
      mkdirSync(dirname(resolve(dbPath)), { recursive: true });
    }
    this.db = openDatabase(dbPath);
    this.storageRoot = resolve(storageRoot ?? join(process.cwd(), 'umem-files-objects'));
    this.maxBytes = maxBytes;
    this.now = now;
    this.requireOwnerScope = requireOwnerScope;
    this.txDepth = 0;
    this.parsers = createDefaultParserRegistry();
    mkdirSync(this.storageRoot, { recursive: true });
    this.init();
  }

  init() {
    assertCapabilities(this.db);
    applySchema(this.db);
    return this;
  }

  _requireExplicitOwnerScope(ownerScope, operation) {
    if (typeof ownerScope !== 'string' || ownerScope.trim() === '') {
      throw ownerScopeRequiredError(operation);
    }
    return ownerScope;
  }

  _assertDocumentOwnerScope(document, ownerScope, operation) {
    if (!this.requireOwnerScope) return;
    this._requireExplicitOwnerScope(ownerScope, operation);
    if (document.owner_scope !== ownerScope) {
      // A mismatched scope is deliberately indistinguishable from an unknown
      // document, so a caller cannot probe another tenant's document ids.
      throw documentNotFoundError(document.id);
    }
  }

  registerParser(parser) {
    this.parsers.register(parser);
    return this;
  }

  close() {
    this.db.close();
  }

  _tx(fn) {
    if (this.txDepth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    } finally {
      this.txDepth = 0;
    }
  }

  _objectPath(digestHex) {
    return join(this.storageRoot, 'objects', digestHex.slice(0, 2), digestHex.slice(2, 4), digestHex);
  }

  /**
   * Resolve a persisted storage path for deletion. Paths are always relative to
   * `storageRoot`; anything that resolves outside the root (absolute paths,
   * `..` traversal, etc.) fails closed before any row or file is touched.
   */
  _deletionPath(relpath, documentId, label) {
    if (typeof relpath !== 'string' || relpath.length === 0 || relpath.includes('\0')) {
      throw lifecycleError('STORAGE_PATH_INVALID', `invalid ${label} path for document: ${documentId}`);
    }
    const fullPath = resolve(this.storageRoot, relpath);
    if (fullPath === this.storageRoot || !fullPath.startsWith(this.storageRoot + sep)) {
      throw lifecycleError('STORAGE_PATH_ESCAPE', `${label} path escapes storageRoot for document: ${documentId}`);
    }
    return fullPath;
  }

  _removeFileIfExists(fullPath) {
    try {
      unlinkSync(fullPath);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }

  _storeObject(bytes, mime) {
    const digest = sha256Bytes(bytes);
    const digestHex = digest.toString('hex');
    const fullPath = this._objectPath(digestHex);
    mkdirSync(resolve(fullPath, '..'), { recursive: true });
    if (!existsSync(fullPath)) writeFileSync(fullPath, bytes, { flag: 'wx' });
    const existing = this.db.prepare('SELECT sha256 FROM file_object WHERE sha256 = ?').get(digest);
    if (!existing) {
      this.db.prepare(`INSERT INTO file_object
        (sha256, storage_relpath, size_bytes, mime, encrypted, created_at)
        VALUES (?, ?, ?, ?, 0, ?)`).run(
        digest,
        fullPath.slice(this.storageRoot.length + 1),
        bytes.length,
        mime,
        this.now(),
      );
    }
    return { digest, digestHex, storageRelpath: fullPath.slice(this.storageRoot.length + 1), sizeBytes: bytes.length };
  }

  _createDocument({ object, originalName, mime, ownerScope, sensitivity, retentionUntil, metadata }) {
    const existing = this.db.prepare(
      'SELECT * FROM file_document WHERE object_sha256 = ? AND owner_scope = ?'
    ).get(object.digest, ownerScope);
    if (existing) return { row: existing, deduped: true };
    const id = randomUUID();
    const timestamp = this.now();
    this.db.prepare(`INSERT INTO file_document
      (id, object_sha256, original_name, mime, owner_scope, sensitivity, status,
       retention_until, metadata_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'received', ?, ?, ?, ?)`).run(
      id,
      object.digest,
      originalName,
      mime,
      ownerScope,
      sensitivity,
      retentionUntil,
      safeJson(metadata),
      timestamp,
      timestamp,
    );
    return { row: this.db.prepare('SELECT * FROM file_document WHERE id = ?').get(id), deduped: false };
  }

  _audit(documentId, action, outcome, detail = {}, inputSha256 = null, outputSha256 = null, actor = 'umem-files') {
    this.db.prepare(`INSERT INTO file_audit
      (document_id, action, actor, outcome, input_sha256, output_sha256, detail_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      documentId,
      action,
      actor,
      outcome,
      inputSha256,
      outputSha256,
      safeJson(detail),
      this.now(),
    );
  }

  _setStatus(documentId, status, detail = {}) {
    this.db.prepare('UPDATE file_document SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, this.now(), documentId);
    this._audit(documentId, 'status', status, detail);
  }

  /** Ingest a UTF-8 string; useful for synthetic fixtures and plain-text sources. */
  ingestText({ text, originalName = 'document.txt', ownerScope = 'default', sensitivity = 3, retentionUntil = null, metadata = {} } = {}) {
    const bytes = Buffer.from(normalizeText(text), 'utf8');
    return this._ingestBytes({ bytes, originalName, ownerScope, sensitivity, retentionUntil, metadata });
  }

  _readSourceFile(sourcePath) {
    const path = resolve(sourcePath);
    const stat = statSync(path);
    if (!stat.isFile()) throw new Error('sourcePath must be a regular file');
    if (stat.size > this.maxBytes) throw new Error(`file exceeds maxBytes (${this.maxBytes})`);
    return { bytes: readFileSync(path), sourceName: basename(path) };
  }

  ingestFile({ sourcePath, originalName = basename(sourcePath), ownerScope = 'default', sensitivity = 3, retentionUntil = null, metadata = {}, parser } = {}) {
    const { bytes } = this._readSourceFile(sourcePath);
    return this._ingestBytes({ bytes, originalName, ownerScope, sensitivity, retentionUntil, metadata, parser });
  }

  /**
   * Receive original bytes without parsing or changing the document away from
   * `received`. Size, macro, and archive/OLE checks still fail closed. The same
   * bytes and owner scope return the existing document instead of a duplicate.
   */
  receiveBytes({
    bytes,
    originalName = 'document.bin',
    ownerScope = 'default',
    sensitivity = 3,
    retentionUntil = null,
    metadata = {},
  } = {}) {
    const data = normalizeBytes(bytes);
    const check = this._prepareReceive(data, String(originalName));
    if (check.rejection) return check.rejection;
    return this._tx(() => {
      const object = this._storeObject(data, check.mime);
      const document = this._createDocument({
        object,
        originalName: String(originalName),
        mime: check.mime,
        ownerScope: String(ownerScope),
        sensitivity: normalizeSensitivity(sensitivity),
        retentionUntil,
        metadata,
      });
      if (!document.deduped) {
        this._audit(document.row.id, 'ingest.receive', 'received', {
          mime: check.mime,
          sizeBytes: data.length,
        }, object.digest);
      }
      return {
        documentId: document.row.id,
        status: document.row.status,
        deduped: document.deduped,
      };
    });
  }

  receiveFile({
    sourcePath,
    originalName = basename(sourcePath),
    ownerScope = 'default',
    sensitivity = 3,
    retentionUntil = null,
    metadata = {},
  } = {}) {
    const { bytes } = this._readSourceFile(sourcePath);
    return this.receiveBytes({
      bytes,
      originalName,
      ownerScope,
      sensitivity,
      retentionUntil,
      metadata,
    });
  }

  _prepareReceive(bytes, originalName) {
    if (bytes.length > this.maxBytes) throw new Error(`file exceeds maxBytes (${this.maxBytes})`);
    const extension = extname(String(originalName)).toLowerCase();
    if (ACTIVE_CONTENT_EXTENSIONS.has(extension)) {
      return { rejection: { status: 'rejected', reason: 'ACTIVE_CONTENT_UNSUPPORTED', documentId: null } };
    }
    if (ARCHIVE_EXTENSIONS.has(extension)) {
      return { rejection: { status: 'rejected', reason: 'ARCHIVE_OR_OLE_REQUIRES_SANDBOX', documentId: null } };
    }
    const mime = detectMime(bytes, originalName);
    if (mime === 'application/zip' || mime === 'application/x-ole-storage') {
      return {
        rejection: { status: 'rejected', reason: 'ARCHIVE_OR_OLE_REQUIRES_SANDBOX', documentId: null },
        mime,
      };
    }
    return { mime };
  }

  _ingestBytes({ bytes, originalName, ownerScope, sensitivity, retentionUntil, metadata, parser } = {}) {
    if (parser !== undefined && typeof parser !== 'function') {
      throw new TypeError('parser override must be a function');
    }
    const check = this._prepareReceive(bytes, String(originalName));
    if (check.rejection) return check.rejection;
    const mime = check.mime;
    const parserEntry = parser
      ? { name: 'custom', version: '1', parse: parser }
      : this.parsers.resolveEntry({ mime, fileName: originalName });
    const result = this._tx(() => {
      const object = this._storeObject(bytes, mime);
      const document = this._createDocument({
        object,
        originalName: String(originalName),
        mime,
        ownerScope: String(ownerScope),
        sensitivity: normalizeSensitivity(sensitivity),
        retentionUntil,
        metadata,
      });
      if (document.deduped && document.row.status === 'committed') {
        return { documentId: document.row.id, status: document.row.status, deduped: true };
      }
      if (!parserEntry) {
        this._setStatus(document.row.id, 'rejected', { code: 'UNSUPPORTED_PARSER', mime });
        return { documentId: document.row.id, status: 'rejected', reason: 'UNSUPPORTED_PARSER', deduped: document.deduped };
      }
      this._setStatus(document.row.id, 'processing', { mime });
      let parsed;
      try {
        parsed = parserEntry.parse({ bytes, fileName: originalName, mime, documentId: document.row.id });
        validateParserResult(parsed);
      } catch (error) {
        this._setStatus(document.row.id, 'failed', { code: 'PARSER_FAILED', message: error.message });
        throw error;
      }
      parsed = {
        ...parsed,
        parserName: parsed.parserName || parserEntry.name,
        parserVersion: parsed.parserVersion || parserEntry.version,
      };
      return this._commitParsedInTransaction(document.row.id, object.digest, parsed);
    });
    return result;
  }

  commitParsedDocument(documentId, parsed, { kind = 'normalized', parserName = 'custom', parserVersion = '1' } = {}) {
    const document = this.db.prepare('SELECT * FROM file_document WHERE id = ?').get(documentId);
    if (!document) throw new Error(`unknown document: ${documentId}`);
    return this._tx(() => this._commitParsedInTransaction(documentId, document.object_sha256, {
      ...parsed,
      parserName: parsed.parserName ?? parserName,
      parserVersion: parsed.parserVersion ?? parserVersion,
      kind,
    }));
  }

  _commitParsedInTransaction(documentId, inputSha256, parsed) {
    validateParserResult(parsed);
    const blocks = normalizeBlocks(parsed.blocks);
    const chunks = chunkBlocks(blocks, parsed.chunkOptions);
    const kind = normalizeArtifactKind(parsed.kind);
    const artifactId = randomUUID();
    const versionRow = this.db.prepare(
      "SELECT COALESCE(MAX(version), 0) + 1 AS version FROM file_artifact WHERE document_id = ? AND kind = ?"
    ).get(documentId, kind);
    const version = Number(versionRow.version);
    const artifactPayload = {
      documentId,
      kind,
      version,
      parserName: parsed.parserName ?? 'custom',
      parserVersion: parsed.parserVersion ?? '1',
      blocks,
      chunks,
      diagnostics: parsed.diagnostics ?? {},
    };
    const artifactBytes = Buffer.from(safeJson(artifactPayload), 'utf8');
    const artifactHash = sha256Bytes(artifactBytes);
    const artifactHex = artifactHash.toString('hex');
    const artifactPath = join(this.storageRoot, 'artifacts', documentId, `${kind}-v${version}.json`);
    mkdirSync(resolve(artifactPath, '..'), { recursive: true });
    const tempPath = `${artifactPath}.${randomUUID()}.tmp`;
    writeFileSync(tempPath, artifactBytes, { flag: 'wx' });
    renameSync(tempPath, artifactPath);
    const relativePath = artifactPath.slice(this.storageRoot.length + 1);
    const createdAt = this.now();
    this.db.prepare(`INSERT INTO file_artifact
      (id, document_id, kind, version, parser_name, parser_version, output_sha256,
       storage_relpath, diagnostics_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      artifactId,
      documentId,
      kind,
      version,
      parsed.parserName ?? 'custom',
      parsed.parserVersion ?? '1',
      artifactHash,
      relativePath,
      safeJson(parsed.diagnostics ?? {}),
      createdAt,
    );

    let nextFtsRowid = Number(this.db.prepare('SELECT COALESCE(MAX(fts_rowid), 0) + 1 AS next FROM file_chunk').get().next);
    const insertBlock = this.db.prepare(`INSERT INTO file_block
      (id, document_id, artifact_id, ordinal, block_type, text, text_sha256,
       locator_json, language, ocr_confidence, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertChunk = this.db.prepare(`INSERT INTO file_chunk
      (id, document_id, artifact_id, ordinal, text, text_sha256, token_count,
       first_block, last_block, locator_json, enrichment_status, enrichment_json,
       fts_rowid, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '{}', ?, ?)`);
    const insertFts = this.db.prepare(
      'INSERT INTO file_chunk_fts(rowid, chunk_id, indexed_text) VALUES (?, ?, ?)'
    );
    for (const block of blocks) {
      const blockId = `${artifactId}:block:${block.ordinal}`;
      insertBlock.run(
        blockId,
        documentId,
        artifactId,
        block.ordinal,
        block.blockType,
        block.text,
        textHash(block.text),
        safeJson(block.locator),
        block.language,
        block.ocrConfidence,
        safeJson(block.metadata),
      );
    }
    for (const chunk of chunks) {
      const chunkId = `${artifactId}:chunk:${chunk.ordinal}`;
      insertChunk.run(
        chunkId,
        documentId,
        artifactId,
        chunk.ordinal,
        chunk.text,
        textHash(chunk.text),
        chunk.tokenCount,
        chunk.firstBlock,
        chunk.lastBlock,
        safeJson(chunk.locator),
        nextFtsRowid,
        createdAt,
      );
      insertFts.run(nextFtsRowid, chunkId, chunk.indexedText);
      nextFtsRowid += 1;
    }
    this.db.prepare('UPDATE file_document SET status = ?, parser_profile = ?, updated_at = ? WHERE id = ?')
      .run('committed', `${parsed.parserName ?? 'custom'}@${parsed.parserVersion ?? '1'}`, createdAt, documentId);
    this._audit(documentId, 'ingest.commit', 'succeeded', {
      blockCount: blocks.length,
      chunkCount: chunks.length,
      artifactId,
      parser: parsed.parserName ?? 'custom',
    }, inputSha256, artifactHash);
    return { documentId, artifactId, status: 'committed', blockCount: blocks.length, chunkCount: chunks.length, artifactSha256: artifactHex };
  }

  getDocument(documentId) {
    return this.db.prepare('SELECT * FROM file_document WHERE id = ?').get(documentId) ?? null;
  }

  /**
   * Explicitly destroy one existing document and its derived rows. This is a
   * hard delete, not a status flag:
   *
   * - artifacts, blocks, chunks, FTS rows, knowledge projections, and jobs are
   *   removed;
   * - the original SHA-256 object (row and file) is removed only when no other
   *   document references that digest;
   * - a redacted `purge` audit row is retained (actor, reason, digest, MIME,
   *   size, and counts only; never source text, file name, or metadata);
   * - missing files are idempotent; a storage path outside `storageRoot` fails
   *   closed with `STORAGE_PATH_ESCAPE` before any row or file is changed.
   *
   * The document row is gone after success, so a repeated purge is
   * `DOCUMENT_NOT_FOUND`. That is deliberate: no tombstone is kept outside the
   * audit trail.
   */
  purgeDocument(documentId, options = {}) {
    assertJobText(documentId, 'documentId');
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('options must be an object');
    }
    const actor = normalizeAuditLabel(options.actor, 'actor', {
      fallback: 'umem-files',
      maxChars: MAX_PURGE_ACTOR_CHARS,
    });
    const reason = normalizeAuditLabel(options.reason, 'reason', {
      fallback: null,
      maxChars: MAX_PURGE_REASON_CHARS,
    });

    return this._tx(() => {
      const document = this.db.prepare('SELECT * FROM file_document WHERE id = ?').get(documentId);
      if (!document) throw documentNotFoundError(documentId);

      const object = this.db.prepare(
        'SELECT sha256, storage_relpath, size_bytes, mime FROM file_object WHERE sha256 = ?'
      ).get(document.object_sha256) ?? null;
      const artifacts = this.db.prepare(
        'SELECT storage_relpath FROM file_artifact WHERE document_id = ? ORDER BY created_at ASC, id ASC'
      ).all(documentId);
      const chunks = this.db.prepare(
        'SELECT fts_rowid FROM file_chunk WHERE document_id = ? ORDER BY ordinal ASC, id ASC'
      ).all(documentId);

      // Resolve and validate every path that may be deleted before mutating
      // any database row. A corrupt/escaping path aborts the whole purge.
      const artifactPaths = artifacts.map((artifact) => this._deletionPath(
        artifact.storage_relpath,
        documentId,
        'artifact',
      ));
      // An artifact must never alias an immutable source object. Without this
      // guard a corrupt row could delete an object still referenced by another
      // document during artifact cleanup.
      const objectPaths = new Set(this.db.prepare(
        'SELECT storage_relpath FROM file_object'
      ).all()
        .filter((row) => typeof row.storage_relpath === 'string')
        .map((row) => resolve(this.storageRoot, row.storage_relpath)));
      for (const fullPath of artifactPaths) {
        if (objectPaths.has(fullPath)) {
          throw lifecycleError(
            'STORAGE_PATH_CONFLICT',
            `artifact path aliases a source object for document: ${documentId}`,
          );
        }
      }
      const remainingReferences = Number(this.db.prepare(
        'SELECT COUNT(*) AS count FROM file_document WHERE object_sha256 = ? AND id <> ?'
      ).get(document.object_sha256, documentId).count);
      const deleteObject = object !== null && remainingReferences === 0;
      const objectPath = deleteObject
        ? this._deletionPath(object.storage_relpath, documentId, 'object')
        : null;

      let knowledgeRowCount = 0;
      for (const table of KNOWLEDGE_TABLES) {
        const result = this.db.prepare(`DELETE FROM ${table} WHERE document_id = ?`).run(documentId);
        knowledgeRowCount += Number(result.changes ?? 0);
      }
      const deleteFts = this.db.prepare('DELETE FROM file_chunk_fts WHERE rowid = ?');
      for (const chunk of chunks) deleteFts.run(chunk.fts_rowid);
      this.db.prepare('DELETE FROM file_chunk WHERE document_id = ?').run(documentId);
      this.db.prepare('DELETE FROM file_block WHERE document_id = ?').run(documentId);
      this.db.prepare('DELETE FROM file_artifact WHERE document_id = ?').run(documentId);
      this.db.prepare('DELETE FROM file_job WHERE document_id = ?').run(documentId);

      const objectSha256 = object ? Buffer.from(object.sha256).toString('hex') : null;
      this._audit(documentId, 'purge', 'purged', {
        sha256: objectSha256,
        mime: document.mime,
        sizeBytes: object ? Number(object.size_bytes) : null,
        reason,
        artifactCount: artifacts.length,
        chunkCount: chunks.length,
        knowledgeRowCount,
      }, document.object_sha256, null, actor);

      // Explicitly detach audit history before deleting the document. The
      // schema also uses ON DELETE SET NULL, but doing it here keeps the
      // operation safe even if a caller opened the database without that
      // pragma.
      this.db.prepare('UPDATE file_audit SET document_id = NULL WHERE document_id = ?').run(documentId);
      this.db.prepare('DELETE FROM file_document WHERE id = ?').run(documentId);
      if (deleteObject) {
        this.db.prepare('DELETE FROM file_object WHERE sha256 = ?').run(document.object_sha256);
      }

      let artifactFilesDeleted = 0;
      for (const fullPath of artifactPaths) {
        if (this._removeFileIfExists(fullPath)) artifactFilesDeleted += 1;
      }
      const objectFileDeleted = objectPath ? this._removeFileIfExists(objectPath) : false;

      return {
        documentId,
        status: 'purged',
        objectSha256,
        objectDeleted: deleteObject,
        objectFileDeleted,
        artifactCount: artifacts.length,
        artifactFilesDeleted,
        chunkCount: chunks.length,
        knowledgeRowCount,
      };
    });
  }

  /**
   * Purge retained documents whose `retention_until` is at or before `now`.
   * Rows without a retention timestamp are never selected automatically.
   * This is manual batch work: there is no timer or background scheduler.
   *
   * Returns only ids/statuses and a count:
   * `{ now, count, documents: [{ documentId, status: 'purged' }] }`.
   */
  purgeExpiredDocuments({ now = this.now(), actor, limit } = {}) {
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new TypeError('now must be a non-negative safe integer');
    }
    const boundedLimit = normalizePurgeLimit(limit);
    const normalizedActor = normalizeAuditLabel(actor, 'actor', {
      fallback: 'umem-files',
      maxChars: MAX_PURGE_ACTOR_CHARS,
    });
    const candidates = this.db.prepare(`SELECT id FROM file_document
      WHERE status <> 'deleted'
        AND retention_until IS NOT NULL
        AND retention_until <= ?
      ORDER BY retention_until ASC, created_at ASC, rowid ASC
      LIMIT ?`).all(now, boundedLimit);

    const documents = [];
    for (const candidate of candidates) {
      const result = this.purgeDocument(candidate.id, {
        actor: normalizedActor,
        reason: 'retention_expired',
      });
      documents.push({ documentId: result.documentId, status: result.status });
    }
    return { now, count: documents.length, documents };
  }

  /**
   * Read the original immutable bytes for a document from the local object
   * directory. This is the only byte-access surface the parse handler needs;
   * callers never receive the SQLite handle or a raw object path.
   */
  readDocumentBytes(documentId) {
    assertJobText(documentId, 'documentId');
    const document = this.getDocument(documentId);
    if (!document) throw new Error(`unknown document: ${documentId}`);
    const object = this.db.prepare(
      'SELECT sha256, storage_relpath, size_bytes FROM file_object WHERE sha256 = ?'
    ).get(document.object_sha256);
    if (!object) throw new Error(`missing object for document: ${documentId}`);
    const fullPath = resolve(this.storageRoot, object.storage_relpath);
    if (fullPath !== this.storageRoot && !fullPath.startsWith(this.storageRoot + sep)) {
      throw new Error(`object path escapes storageRoot for document: ${documentId}`);
    }
    const bytes = readFileSync(fullPath);
    const expectedSha256 = Buffer.from(object.sha256);
    if (bytes.length !== Number(object.size_bytes) || !sha256Bytes(bytes).equals(expectedSha256)) {
      const error = new Error('stored object failed its integrity check');
      error.code = 'OBJECT_INTEGRITY_MISMATCH';
      throw error;
    }
    return bytes;
  }

  /** Mark a document rejected without parsing it; used for unsupported adapters. */
  rejectDocument(documentId, reason, detail = {}) {
    assertJobText(documentId, 'documentId');
    assertJobText(reason, 'reason');
    if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) {
      throw new TypeError('detail must be an object');
    }
    return this._tx(() => {
      const document = this.getDocument(documentId);
      if (!document) throw new Error(`unknown document: ${documentId}`);
      this._setStatus(documentId, 'rejected', { ...detail, code: reason });
      return this.getDocument(documentId);
    });
  }

  listChunks(documentId) {
    return this.db.prepare(
      'SELECT * FROM file_chunk WHERE document_id = ? ORDER BY ordinal ASC'
    ).all(documentId).map((row) => ({
      ...row,
      locator: JSON.parse(row.locator_json),
      enrichment: JSON.parse(row.enrichment_json),
    }));
  }

  /**
   * Read-only enrichment counts for one document. Only ids, ordinals, and
   * statuses are selected, so chunk text can never leak through the summary.
   * Unknown documents throw `DOCUMENT_NOT_FOUND` instead of returning zeros.
   */
  getEnrichmentSummary(documentId) {
    assertJobText(documentId, 'documentId');
    const document = this.db.prepare('SELECT id FROM file_document WHERE id = ?').get(documentId);
    if (!document) {
      const error = new Error(`unknown document: ${documentId}`);
      error.code = 'DOCUMENT_NOT_FOUND';
      throw error;
    }
    const rows = this.db.prepare(`SELECT id, ordinal, enrichment_status
      FROM file_chunk
      WHERE document_id = ?
      ORDER BY ordinal ASC, id ASC`).all(documentId);
    return summarizeEnrichment(documentId, rows);
  }

  enqueueJob(documentId, stage, idempotencyKey) {
    assertJobText(documentId, 'documentId');
    assertJobText(stage, 'stage');
    assertJobText(idempotencyKey, 'idempotencyKey');
    return this._tx(() => {
      const document = this.db.prepare('SELECT id FROM file_document WHERE id = ?').get(documentId);
      if (!document) throw new Error(`unknown document: ${documentId}`);
      const existing = this.db.prepare('SELECT * FROM file_job WHERE idempotency_key = ?').get(idempotencyKey);
      if (existing) {
        if (existing.document_id !== documentId || existing.stage !== stage) {
          throw jobStateError(
            'IDEMPOTENCY_KEY_CONFLICT',
            `idempotency key already used by job ${existing.id} for document ${existing.document_id} stage ${existing.stage}`,
          );
        }
        return existing;
      }
      const id = randomUUID();
      const timestamp = this.now();
      this.db.prepare(`INSERT INTO file_job
        (id, document_id, stage, status, idempotency_key, attempts, error_json, created_at, updated_at)
        VALUES (?, ?, ?, 'queued', ?, 0, '{}', ?, ?)`).run(
        id,
        documentId,
        stage,
        idempotencyKey,
        timestamp,
        timestamp,
      );
      return this.getJob(id);
    });
  }

  claimNextJob({ now = this.now(), leaseMs = DEFAULT_JOB_LEASE_MS } = {}) {
    if (!Number.isInteger(now) || now < 0) throw new TypeError('now must be a non-negative integer');
    if (!Number.isInteger(leaseMs) || leaseMs <= 0) throw new TypeError('leaseMs must be a positive integer');
    const leaseUntil = now + leaseMs;
    if (!Number.isSafeInteger(leaseUntil)) throw new TypeError('leaseMs overflows lease_until');
    return this._tx(() => {
      const candidate = this.db.prepare(`SELECT id FROM file_job
        WHERE status = 'queued'
           OR (status = 'running' AND lease_until IS NOT NULL AND lease_until <= ?)
        ORDER BY created_at ASC, rowid ASC
        LIMIT 1`).get(now);
      if (!candidate) return null;
      const result = this.db.prepare(`UPDATE file_job
        SET status = 'running', attempts = attempts + 1, lease_until = ?,
            error_code = NULL, error_json = '{}', updated_at = ?
        WHERE id = ?
          AND (status = 'queued'
               OR (status = 'running' AND lease_until IS NOT NULL AND lease_until <= ?))`)
        .run(leaseUntil, now, candidate.id, now);
      if (Number(result.changes) !== 1) return null;
      return this.getJob(candidate.id);
    });
  }

  completeJob(jobId) {
    return this._tx(() => {
      const job = this.getJob(jobId);
      if (!job) throw new Error(`unknown job: ${jobId}`);
      if (job.status !== 'running') {
        throw jobStateError(
          'INVALID_JOB_TRANSITION',
          `job ${jobId} cannot complete from status ${job.status}`,
        );
      }
      this.db.prepare(`UPDATE file_job
        SET status = 'succeeded', lease_until = NULL, error_code = NULL,
            error_json = '{}', updated_at = ?
        WHERE id = ? AND status = 'running'`).run(this.now(), jobId);
      return this.getJob(jobId);
    });
  }

  failJob(jobId, { errorCode, detail = {}, retryable = false, blocked = false } = {}) {
    return this._tx(() => {
      const job = this.getJob(jobId);
      if (!job) throw new Error(`unknown job: ${jobId}`);
      assertJobText(errorCode, 'errorCode');
      if (typeof retryable !== 'boolean') throw new TypeError('retryable must be a boolean');
      if (typeof blocked !== 'boolean') throw new TypeError('blocked must be a boolean');
      if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) {
        throw new TypeError('detail must be an object');
      }
      if (job.status !== 'running') {
        throw jobStateError(
          'INVALID_JOB_TRANSITION',
          `job ${jobId} cannot fail from status ${job.status}`,
        );
      }
      const errorJson = safeJson(detail);
      const status = blocked ? 'blocked' : (retryable ? 'queued' : 'failed');
      this.db.prepare(`UPDATE file_job
        SET status = ?, lease_until = NULL, error_code = ?, error_json = ?, updated_at = ?
        WHERE id = ? AND status = 'running'`).run(
        status,
        errorCode,
        errorJson,
        this.now(),
        jobId,
      );
      return this.getJob(jobId);
    });
  }

  getJob(jobId) {
    if (typeof jobId !== 'string' || jobId.length === 0) return null;
    return this.db.prepare('SELECT * FROM file_job WHERE id = ?').get(jobId) ?? null;
  }

  listJobs({ documentId, status, stage, limit = 100 } = {}) {
    const clauses = [];
    const params = [];
    if (documentId !== undefined) {
      assertJobText(documentId, 'documentId');
      clauses.push('document_id = ?');
      params.push(documentId);
    }
    if (status !== undefined) {
      if (!JOB_STATUSES.has(status)) {
        throw new TypeError(`status must be one of: ${[...JOB_STATUSES].join(', ')}`);
      }
      clauses.push('status = ?');
      params.push(status);
    }
    if (stage !== undefined) {
      assertJobText(stage, 'stage');
      clauses.push('stage = ?');
      params.push(stage);
    }
    const boundedLimit = Math.max(1, Math.min(1000, Number(limit) || 100));
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM file_job
      ${where}
      ORDER BY created_at ASC, rowid ASC
      LIMIT ?`).all(...params, boundedLimit);
  }

  _synonymGroupView(row) {
    if (!row) return null;
    const terms = this.db.prepare(`SELECT raw_term, normalized_term, weight, ordinal
      FROM file_synonym_term WHERE group_owner_scope = ? AND group_id = ?
      ORDER BY ordinal ASC, normalized_term ASC`)
      .all(row.owner_scope, row.id)
      .map((term) => ({
        term: term.raw_term,
        rawTerm: term.raw_term,
        normalizedTerm: term.normalized_term,
        normalized_term: term.normalized_term,
        weight: Number(term.weight),
        ordinal: Number(term.ordinal),
      }));
    return {
      id: row.id,
      groupId: row.id,
      ownerScope: row.owner_scope,
      owner_scope: row.owner_scope,
      language: row.language,
      domain: row.domain,
      status: row.status,
      version: Number(row.version),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
      terms,
    };
  }

  /** Register or replace one local, owner-scoped synonym group. */
  registerSynonymGroup(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new TypeError('synonym group input must be an object');
    }
    const ownerScope = normalizeSynonymOwnerScope(input.ownerScope, {
      requireOwnerScope: this.requireOwnerScope,
      operation: 'registerSynonymGroup',
    });
    const id = normalizeSynonymGroupId(input.groupId ?? input.id);
    const language = normalizeSynonymLabel(input.language, 'language', 32);
    const domain = normalizeSynonymLabel(input.domain, 'domain');
    const status = input.status ?? 'active';
    if (!SYNONYM_STATUSES.has(status)) {
      throw new TypeError(`status must be one of: ${[...SYNONYM_STATUSES].join(', ')}`);
    }
    const terms = normalizeSynonymTermsInput(input);
    const actor = normalizeAuditLabel(input.actor, 'actor', {
      fallback: 'umem-files',
      maxChars: MAX_PURGE_ACTOR_CHARS,
    });

    return this._tx(() => {
      const existing = this.db.prepare(
        'SELECT * FROM file_synonym_group WHERE id = ? AND owner_scope = ?'
      ).get(id, ownerScope);
      let version;
      if (input.version !== undefined) {
        if (!Number.isSafeInteger(input.version) || input.version <= 0) {
          throw new TypeError('version must be a positive safe integer');
        }
        version = input.version;
      } else {
        version = existing ? Number(existing.version) + 1 : 1;
      }
      const timestamp = this.now();
      if (existing) {
        this.db.prepare(`UPDATE file_synonym_group
          SET language = ?, domain = ?, status = ?, version = ?, updated_at = ?
          WHERE id = ? AND owner_scope = ?`).run(
          language, domain, status, version, timestamp, id, ownerScope,
        );
        this.db.prepare('DELETE FROM file_synonym_term WHERE group_owner_scope = ? AND group_id = ?')
          .run(ownerScope, id);
      } else {
        this.db.prepare(`INSERT INTO file_synonym_group
          (id, owner_scope, language, domain, status, version, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
          id, ownerScope, language, domain, status, version, timestamp, timestamp,
        );
      }
      const insert = this.db.prepare(`INSERT INTO file_synonym_term
        (id, group_id, group_owner_scope, raw_term, normalized_term, weight, ordinal, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const term of terms) {
        insert.run(randomUUID(), id, ownerScope, term.rawTerm, term.normalized, term.weight, term.ordinal, timestamp);
      }
      this._audit(null, existing ? 'synonym.replace' : 'synonym.register', 'succeeded', {
        groupId: id,
        ownerScope,
        language,
        domain,
        status,
        version,
        termCount: terms.length,
      }, null, null, actor);
      return this._synonymGroupView(
        this.db.prepare('SELECT * FROM file_synonym_group WHERE id = ? AND owner_scope = ?').get(id, ownerScope),
      );
    });
  }

  upsertSynonymGroup(input = {}) {
    return this.registerSynonymGroup(input);
  }

  replaceSynonymGroup(input = {}) {
    return this.registerSynonymGroup(input);
  }

  deleteSynonymGroup(groupId, options = {}) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('options must be an object');
    }
    const ownerScope = normalizeSynonymOwnerScope(options.ownerScope, {
      requireOwnerScope: this.requireOwnerScope,
      operation: 'deleteSynonymGroup',
    });
    const id = normalizeRequiredSynonymGroupId(groupId);
    const actor = normalizeAuditLabel(options.actor, 'actor', {
      fallback: 'umem-files',
      maxChars: MAX_PURGE_ACTOR_CHARS,
    });
    return this._tx(() => {
      const row = this.db.prepare(
        'SELECT * FROM file_synonym_group WHERE id = ? AND owner_scope = ?'
      ).get(id, ownerScope);
      if (!row) return { groupId: id, ownerScope, deleted: false };
      const termCount = Number(this.db.prepare(
        'SELECT COUNT(*) AS count FROM file_synonym_term WHERE group_owner_scope = ? AND group_id = ?'
      ).get(ownerScope, id).count);
      this.db.prepare('DELETE FROM file_synonym_group WHERE id = ? AND owner_scope = ?').run(id, ownerScope);
      this._audit(null, 'synonym.delete', 'succeeded', {
        groupId: id,
        ownerScope,
        version: Number(row.version),
        termCount,
      }, null, null, actor);
      return { groupId: id, ownerScope, deleted: true };
    });
  }

  listSynonymGroups(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('options must be an object');
    }
    const ownerScope = normalizeSynonymOwnerScope(options.ownerScope, {
      requireOwnerScope: this.requireOwnerScope,
      operation: 'listSynonymGroups',
    });
    const clauses = ['owner_scope = ?'];
    const params = [ownerScope];
    if (options.status !== undefined) {
      if (!SYNONYM_STATUSES.has(options.status)) throw new TypeError('status must be active or inactive');
      clauses.push('status = ?');
      params.push(options.status);
    }
    const language = normalizeSynonymLabel(options.language, 'language', 32);
    const domain = normalizeSynonymLabel(options.domain, 'domain');
    if (language !== null) { clauses.push('language = ?'); params.push(language); }
    if (domain !== null) { clauses.push('domain = ?'); params.push(domain); }
    const limit = normalizeSynonymLimit(options.limit, 100, 1000, 'limit');
    const rows = this.db.prepare(`SELECT * FROM file_synonym_group
      WHERE ${clauses.join(' AND ')} ORDER BY id ASC LIMIT ?`).all(...params, limit);
    return rows.map((row) => this._synonymGroupView(row));
  }

  getSynonymGroup(groupId, options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('options must be an object');
    }
    const ownerScope = normalizeSynonymOwnerScope(options.ownerScope, {
      requireOwnerScope: this.requireOwnerScope,
      operation: 'getSynonymGroup',
    });
    const id = normalizeRequiredSynonymGroupId(groupId);
    const row = this.db.prepare(
      'SELECT * FROM file_synonym_group WHERE id = ? AND owner_scope = ?'
    ).get(id, ownerScope);
    return this._synonymGroupView(row);
  }

  listSynonyms(options = {}) {
    return this.listSynonymGroups(options);
  }

  /** Return the original query plus deterministic, owner-scoped synonym terms. */
  expandSynonyms(query, options = {}) {
    if (typeof query !== 'string') throw new TypeError('query must be a string');
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('options must be an object');
    }
    const ownerScope = normalizeSynonymOwnerScope(options.ownerScope, {
      requireOwnerScope: this.requireOwnerScope,
      operation: 'expandSynonyms',
    });
    const maxGroups = normalizeSynonymLimit(
      options.maxGroups ?? options.maxSynonymGroups,
      DEFAULT_SYNONYM_GROUP_LIMIT,
      MAX_SYNONYM_GROUP_LIMIT,
      'maxGroups',
    );
    const maxTerms = normalizeSynonymLimit(
      options.maxTerms ?? options.maxSynonymTerms,
      DEFAULT_SYNONYM_TERM_LIMIT,
      MAX_SYNONYM_TERM_LIMIT,
      'maxTerms',
    );
    const language = normalizeSynonymLabel(options.language, 'language', 32);
    const domain = normalizeSynonymLabel(options.domain, 'domain');
    const normalizedQuery = normalizeKnowledgeName(query).replace(/\s+/gu, ' ');
    const original = {
      term: query,
      rawTerm: query,
      normalizedTerm: normalizedQuery,
      source: 'original',
      weight: 1,
      groupId: null,
      language: null,
      domain: null,
    };
    if (normalizedQuery.length === 0 || indexTokens(query).trim().length === 0) {
      return { query, ownerScope, terms: [], expandedTerms: [], groups: [], truncated: false };
    }

    const clauses = ['g.owner_scope = ?', 'g.status = \'active\''];
    const params = [ownerScope];
    if (language !== null) {
      clauses.push('(g.language IS NULL OR g.language = ?)');
      params.push(language);
    }
    if (domain !== null) {
      clauses.push('(g.domain IS NULL OR g.domain = ?)');
      params.push(domain);
    }
    const rows = this.db.prepare(`SELECT g.id AS group_id, g.owner_scope, g.language, g.domain,
        g.version, t.raw_term, t.normalized_term, t.weight, t.ordinal
      FROM file_synonym_group g
      JOIN file_synonym_term t
        ON t.group_id = g.id AND t.group_owner_scope = g.owner_scope
      WHERE ${clauses.join(' AND ')}
      ORDER BY g.id ASC, t.ordinal ASC, t.normalized_term ASC`).all(...params);
    const allGroups = new Map();
    for (const row of rows) {
      if (!allGroups.has(row.group_id)) allGroups.set(row.group_id, {
        id: row.group_id,
        ownerScope: row.owner_scope,
        language: row.language,
        domain: row.domain,
        version: Number(row.version),
        terms: [],
      });
      allGroups.get(row.group_id).terms.push(row);
    }
    const byGroup = [...allGroups.values()]
      .filter((group) => group.terms.some((term) => queryTermMatches(normalizedQuery, term.normalized_term)))
      .map((group) => ({
        ...group,
        bestWeight: Math.max(...group.terms
          .filter((term) => queryTermMatches(normalizedQuery, term.normalized_term))
          .map((term) => Number(term.weight))),
      }));
    const groups = byGroup
      .sort((a, b) => b.bestWeight - a.bestWeight || a.id.localeCompare(b.id))
      .slice(0, maxGroups);
    const terms = [original];
    const seen = new Set([normalizedQuery]);
    let truncated = byGroup.length > groups.length;
    const candidates = new Map();
    groups.forEach((group, groupOrdinal) => {
      for (const row of group.terms) {
        if (seen.has(row.normalized_term)) continue;
        const candidate = {
          row,
          group,
          groupOrdinal,
          weight: Number(row.weight),
        };
        const previous = candidates.get(row.normalized_term);
        if (!previous
          || candidate.weight > previous.weight
          || (candidate.weight === previous.weight && candidate.groupOrdinal < previous.groupOrdinal)) {
          candidates.set(row.normalized_term, candidate);
        }
      }
    });
    const orderedCandidates = [...candidates.values()].sort((a, b) => b.weight - a.weight
      || a.groupOrdinal - b.groupOrdinal
      || Number(a.row.ordinal) - Number(b.row.ordinal)
      || a.row.normalized_term.localeCompare(b.row.normalized_term));
    for (const candidate of orderedCandidates) {
      if (terms.length - 1 >= maxTerms) {
        truncated = true;
        break;
      }
      const { row, group } = candidate;
      seen.add(row.normalized_term);
      terms.push({
        term: row.raw_term,
        rawTerm: row.raw_term,
        normalizedTerm: row.normalized_term,
        source: 'synonym',
        weight: Number(row.weight),
        groupId: group.id,
        language: group.language,
        domain: group.domain,
      });
    }
    return {
      query,
      ownerScope,
      terms,
      expandedTerms: terms.slice(1).map((term) => term.term),
      groups: groups.map((group) => ({
        groupId: group.id,
        ownerScope: group.ownerScope,
        language: group.language,
        domain: group.domain,
        version: group.version,
        matchedTermCount: group.terms.length,
      })),
      truncated,
    };
  }

  expandQuery(query, options = {}) {
    return this.expandSynonyms(query, options);
  }

  search(query, {
    limit = 20,
    ownerScope,
    maxSensitivity = 3,
    expandSynonyms = false,
    language,
    domain,
    maxSynonymGroups,
    maxSynonymTerms,
    maxGroups,
    maxTerms,
  } = {}) {
    if (this.requireOwnerScope) this._requireExplicitOwnerScope(ownerScope, 'search');
    const boundedLimit = Math.max(1, Math.min(200, Number(limit) || 20));
    const baseClauses = ['file_chunk_fts MATCH ?', 'd.sensitivity <= ?', 'd.status = \'committed\''];
    const queryParams = [Number(maxSensitivity)];

    if (!expandSynonyms) {
      const ftsQuery = quoteFtsTokens(query);
      if (ftsQuery.length === 0) return [];
      const clauses = [...baseClauses];
      const params = [ftsQuery, ...queryParams];
      if (ownerScope) { clauses.push('d.owner_scope = ?'); params.push(ownerScope); }
      params.push(boundedLimit);
      return this.db.prepare(`SELECT c.id, c.document_id, c.ordinal, c.text, c.locator_json,
          d.original_name, d.mime, d.sensitivity, d.owner_scope,
          bm25(file_chunk_fts) AS rank
        FROM file_chunk_fts
        JOIN file_chunk c ON c.fts_rowid = file_chunk_fts.rowid
        JOIN file_document d ON d.id = c.document_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY rank ASC, c.document_id ASC, c.ordinal ASC, c.id ASC LIMIT ?`).all(...params).map((row) => ({
        ...row,
        locator: JSON.parse(row.locator_json),
      }));
    }

    const expansion = this.expandSynonyms(query, {
      ownerScope,
      language,
      domain,
      maxSynonymGroups: maxSynonymGroups ?? maxGroups,
      maxSynonymTerms: maxSynonymTerms ?? maxTerms,
    });
    const rowsById = new Map();
    for (const variant of expansion.terms) {
      const ftsQuery = quoteFtsTokens(variant.term);
      if (ftsQuery.length === 0) continue;
      const clauses = [...baseClauses];
      const params = [ftsQuery, ...queryParams];
      if (ownerScope) { clauses.push('d.owner_scope = ?'); params.push(ownerScope); }
      params.push(Math.max(boundedLimit, 200));
      const rows = this.db.prepare(`SELECT c.id, c.document_id, c.ordinal, c.text, c.locator_json,
          d.original_name, d.mime, d.sensitivity, d.owner_scope,
          bm25(file_chunk_fts) AS rank
        FROM file_chunk_fts
        JOIN file_chunk c ON c.fts_rowid = file_chunk_fts.rowid
        JOIN file_document d ON d.id = c.document_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY rank ASC, c.document_id ASC, c.ordinal ASC, c.id ASC LIMIT ?`).all(...params);
      for (const row of rows) {
        const exactMatch = queryTermMatches(
          normalizeKnowledgeName(row.text).replace(/\s+/gu, ' '),
          variant.normalizedTerm,
        );
        const sourcePriority = variant.source === 'original'
          ? (exactMatch ? 0 : 2)
          : (exactMatch ? 1 : 3);
        const current = rowsById.get(row.id);
        if (!current) {
          rowsById.set(row.id, {
            ...row,
            locator: JSON.parse(row.locator_json),
            match_source: variant.source,
            match_sources: exactMatch ? [variant.source] : [],
            matched_terms: exactMatch ? [variant.term] : [],
            synonym_weight: Number(variant.weight),
            _sourcePriority: sourcePriority,
            _bestRank: Number(row.rank),
          });
          continue;
        }
        if (exactMatch && !current.match_sources.includes(variant.source)) current.match_sources.push(variant.source);
        if (exactMatch && !current.matched_terms.includes(variant.term)) current.matched_terms.push(variant.term);
        const better = sourcePriority < current._sourcePriority
          || (sourcePriority === current._sourcePriority && Number(variant.weight) > current.synonym_weight)
          || (sourcePriority === current._sourcePriority
            && Number(variant.weight) === current.synonym_weight
            && Number(row.rank) < current._bestRank);
        if (better) {
          current.match_source = variant.source;
          current.synonym_weight = Number(variant.weight);
          current._sourcePriority = sourcePriority;
          current._bestRank = Number(row.rank);
          current.rank = row.rank;
        }
      }
    }
    return [...rowsById.values()]
      .sort((a, b) => a._sourcePriority - b._sourcePriority
        || b.synonym_weight - a.synonym_weight
        || a._bestRank - b._bestRank
        || a.document_id.localeCompare(b.document_id)
        || a.ordinal - b.ordinal
        || a.id.localeCompare(b.id))
      .slice(0, boundedLimit)
      .map((row) => {
        const { _sourcePriority, _bestRank, ...result } = row;
        return result;
      });
  }

  updateEnrichment(chunkId, enrichment, { status = 'succeeded', profile, model } = {}) {
    const chunk = this.db.prepare('SELECT * FROM file_chunk WHERE id = ?').get(chunkId);
    if (!chunk) throw new Error(`unknown chunk: ${chunkId}`);
    const json = safeJson(enrichment);
    const knowledgeProfile = normalizeKnowledgeProfile(profile, model);
    this._tx(() => {
      this.db.prepare('UPDATE file_chunk SET enrichment_status = ?, enrichment_json = ? WHERE id = ?')
        .run(status, json, chunkId);

      // A retry always starts from an empty projection. Failed, skipped, and
      // needs_review chunks therefore cannot keep a stale active knowledge row.
      this.db.prepare('DELETE FROM file_knowledge_summary WHERE chunk_id = ?').run(chunkId);
      this.db.prepare('DELETE FROM file_knowledge_claim WHERE chunk_id = ?').run(chunkId);
      this.db.prepare('DELETE FROM file_knowledge_tag WHERE chunk_id = ?').run(chunkId);
      this.db.prepare('DELETE FROM file_knowledge_entity WHERE chunk_id = ?').run(chunkId);
      this.db.prepare('DELETE FROM file_knowledge_relation WHERE chunk_id = ?').run(chunkId);

      let claimCount = 0;
      let tagCount = 0;
      let entityCount = 0;
      let relationCount = 0;
      if (status === 'succeeded') {
        const projection = buildKnowledgeProjection(enrichment, chunk);
        if (projection.valid) {
          const timestamp = this.now();
          if (projection.summary.length > 0) {
            this.db.prepare(`INSERT INTO file_knowledge_summary
              (chunk_id, document_id, summary, profile, model, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
              chunkId,
              chunk.document_id,
              projection.summary,
              knowledgeProfile.profile,
              knowledgeProfile.model,
              timestamp,
              timestamp,
            );
          }
          const insertClaim = this.db.prepare(`INSERT INTO file_knowledge_claim
            (id, document_id, chunk_id, ordinal, claim_text, evidence_text,
             evidence_sha256, confidence, locator_json, profile, model, status,
             created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`);
          for (const claim of projection.claims) {
            insertClaim.run(
              randomUUID(),
              chunk.document_id,
              chunkId,
              claim.ordinal,
              claim.claimText,
              claim.evidenceText,
              claim.evidenceSha256,
              claim.confidence,
              chunk.locator_json,
              knowledgeProfile.profile,
              knowledgeProfile.model,
              timestamp,
              timestamp,
            );
          }
          const insertTag = this.db.prepare(`INSERT INTO file_knowledge_tag
            (id, document_id, chunk_id, tag, tag_normalized, profile, model, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
          for (const tag of projection.tags) {
            insertTag.run(
              randomUUID(),
              chunk.document_id,
              chunkId,
              tag.tag,
              tag.tagNormalized,
              knowledgeProfile.profile,
              knowledgeProfile.model,
              timestamp,
            );
          }
          const insertEntity = this.db.prepare(`INSERT INTO file_knowledge_entity
            (id, document_id, chunk_id, ordinal, name, name_normalized, entity_type,
             evidence_text, evidence_sha256, confidence, locator_json, profile, model,
             status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`);
          for (let ordinal = 0; ordinal < projection.entities.length; ordinal += 1) {
            const entity = projection.entities[ordinal];
            insertEntity.run(
              randomUUID(),
              chunk.document_id,
              chunkId,
              ordinal,
              entity.name,
              normalizeKnowledgeName(entity.name),
              entity.type,
              entity.evidence,
              textHash(entity.evidence),
              entity.confidence,
              chunk.locator_json,
              knowledgeProfile.profile,
              knowledgeProfile.model,
              timestamp,
              timestamp,
            );
          }
          const insertRelation = this.db.prepare(`INSERT INTO file_knowledge_relation
            (id, document_id, chunk_id, ordinal, subject, predicate, object,
             subject_normalized, predicate_normalized, object_normalized,
             evidence_text, evidence_sha256, confidence, locator_json, profile, model,
             status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`);
          for (let ordinal = 0; ordinal < projection.relations.length; ordinal += 1) {
            const relation = projection.relations[ordinal];
            insertRelation.run(
              randomUUID(),
              chunk.document_id,
              chunkId,
              ordinal,
              relation.subject,
              relation.predicate,
              relation.object,
              normalizeKnowledgeName(relation.subject),
              normalizeKnowledgeName(relation.predicate),
              normalizeKnowledgeName(relation.object),
              relation.evidence,
              textHash(relation.evidence),
              relation.confidence,
              chunk.locator_json,
              knowledgeProfile.profile,
              knowledgeProfile.model,
              timestamp,
              timestamp,
            );
          }
          claimCount = projection.claims.length;
          tagCount = projection.tags.length;
          entityCount = projection.entities.length;
          relationCount = projection.relations.length;
        }
      }

      this._audit(chunk.document_id, 'enrichment', status, {
        chunkId,
        claimCount,
        tagCount,
        entityCount,
        relationCount,
      });
    });
    return this.db.prepare('SELECT * FROM file_chunk WHERE id = ?').get(chunkId);
  }

  _requireDocument(documentId, ownerScope) {
    assertJobText(documentId, 'documentId');
    if (this.requireOwnerScope) {
      // Reject a caller who forgot the tenant boundary before looking up any
      // document id, so the error is stable even for unknown ids.
      this._requireExplicitOwnerScope(ownerScope, 'knowledge query');
    }
    const document = this.db.prepare(
      'SELECT id, owner_scope FROM file_document WHERE id = ?'
    ).get(documentId);
    if (!document) {
      const error = new Error(`unknown document: ${documentId}`);
      error.code = 'DOCUMENT_NOT_FOUND';
      throw error;
    }
    this._assertDocumentOwnerScope(document, ownerScope, 'knowledge query');
    return document;
  }

  /**
   * Read structured knowledge claims for one document. The source chunk text
   * and enrichment JSON are never returned here; callers receive the grounded
   * claim, exact evidence, evidence digest, confidence, and inherited chunk
   * locator only.
   *
   * Options: `{ chunkId?, status?, limit?, ownerScope? }`. Unknown documents throw
   * `DOCUMENT_NOT_FOUND`; a known document with no claims returns `[]`.
   */
  listKnowledgeClaims(documentId, options = {}) {
    const ownerScope = options && typeof options === 'object' && !Array.isArray(options)
      ? options.ownerScope
      : undefined;
    this._requireDocument(documentId, ownerScope);
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('options must be an object');
    }
    const clauses = ['k.document_id = ?'];
    const params = [documentId];
    if (options.chunkId !== undefined) {
      assertJobText(options.chunkId, 'chunkId');
      clauses.push('k.chunk_id = ?');
      params.push(options.chunkId);
    }
    if (options.status !== undefined) {
      if (!KNOWLEDGE_STATUSES.has(options.status)) {
        throw new TypeError(`status must be one of: ${[...KNOWLEDGE_STATUSES].join(', ')}`);
      }
      clauses.push('k.status = ?');
      params.push(options.status);
    }
    params.push(boundedKnowledgeLimit(options.limit));
    return this.db.prepare(`SELECT k.*
      FROM file_knowledge_claim k
      JOIN file_chunk c ON c.id = k.chunk_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY c.ordinal ASC, k.ordinal ASC, k.id ASC
      LIMIT ?`).all(...params).map(knowledgeRowView);
  }

  /**
   * Read structured knowledge tags for one document. Options:
   * `{ chunkId?, tag?, tagNormalized?, limit?, ownerScope? }`. `tag` is normalized with
   * the same NFC/trim/casefold rule before lookup and still returns the
   * originally stored tag in the `tag` column.
   */
  listKnowledgeTags(documentId, options = {}) {
    const ownerScope = options && typeof options === 'object' && !Array.isArray(options)
      ? options.ownerScope
      : undefined;
    this._requireDocument(documentId, ownerScope);
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('options must be an object');
    }
    const clauses = ['t.document_id = ?'];
    const params = [documentId];
    if (options.chunkId !== undefined) {
      assertJobText(options.chunkId, 'chunkId');
      clauses.push('t.chunk_id = ?');
      params.push(options.chunkId);
    }
    if (options.tag !== undefined || options.tagNormalized !== undefined) {
      const raw = options.tagNormalized ?? options.tag;
      if (typeof raw !== 'string') throw new TypeError('tag must be a string');
      clauses.push('t.tag_normalized = ?');
      params.push(normalizeKnowledgeTag(raw));
    }
    params.push(boundedKnowledgeLimit(options.limit));
    return this.db.prepare(`SELECT t.*
      FROM file_knowledge_tag t
      JOIN file_chunk c ON c.id = t.chunk_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY c.ordinal ASC, t.tag_normalized ASC, t.id ASC
      LIMIT ?`).all(...params);
  }

  /**
   * Read structured knowledge entities for one document. Options:
   * `{ chunkId?, name?, type?, status?, limit?, ownerScope? }`. `name` is normalized with
   * the same NFC/trim/casefold rule as storage before lookup; `type` is an
   * exact case-sensitive match on the stored entity type. Unknown documents
   * throw `DOCUMENT_NOT_FOUND`; a known document with no entities returns `[]`.
   */
  listKnowledgeEntities(documentId, options = {}) {
    const ownerScope = options && typeof options === 'object' && !Array.isArray(options)
      ? options.ownerScope
      : undefined;
    this._requireDocument(documentId, ownerScope);
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('options must be an object');
    }
    const clauses = ['e.document_id = ?'];
    const params = [documentId];
    if (options.chunkId !== undefined) {
      assertJobText(options.chunkId, 'chunkId');
      clauses.push('e.chunk_id = ?');
      params.push(options.chunkId);
    }
    if (options.name !== undefined) {
      if (typeof options.name !== 'string') throw new TypeError('name must be a string');
      clauses.push('e.name_normalized = ?');
      params.push(normalizeKnowledgeName(options.name));
    }
    if (options.type !== undefined) {
      assertJobText(options.type, 'type');
      clauses.push('e.entity_type = ?');
      params.push(options.type.trim());
    }
    if (options.status !== undefined) {
      if (!KNOWLEDGE_STATUSES.has(options.status)) {
        throw new TypeError(`status must be one of: ${[...KNOWLEDGE_STATUSES].join(', ')}`);
      }
      clauses.push('e.status = ?');
      params.push(options.status);
    }
    params.push(boundedKnowledgeLimit(options.limit));
    return this.db.prepare(`SELECT e.*
      FROM file_knowledge_entity e
      JOIN file_chunk c ON c.id = e.chunk_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY c.ordinal ASC, e.ordinal ASC, e.id ASC
      LIMIT ?`).all(...params).map(knowledgeRowView);
  }

  /**
   * Read structured knowledge relations for one document. Options:
   * `{ chunkId?, subject?, predicate?, object?, status?, limit?, ownerScope? }`. Subject,
   * predicate, and object filters use the same NFC/trim/casefold key as
   * storage. Unknown documents throw `DOCUMENT_NOT_FOUND`.
   */
  listKnowledgeRelations(documentId, options = {}) {
    const ownerScope = options && typeof options === 'object' && !Array.isArray(options)
      ? options.ownerScope
      : undefined;
    this._requireDocument(documentId, ownerScope);
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('options must be an object');
    }
    const clauses = ['r.document_id = ?'];
    const params = [documentId];
    if (options.chunkId !== undefined) {
      assertJobText(options.chunkId, 'chunkId');
      clauses.push('r.chunk_id = ?');
      params.push(options.chunkId);
    }
    for (const field of ['subject', 'predicate', 'object']) {
      if (options[field] === undefined) continue;
      if (typeof options[field] !== 'string') throw new TypeError(`${field} must be a string`);
      clauses.push(`r.${field}_normalized = ?`);
      params.push(normalizeKnowledgeName(options[field]));
    }
    if (options.status !== undefined) {
      if (!KNOWLEDGE_STATUSES.has(options.status)) {
        throw new TypeError(`status must be one of: ${[...KNOWLEDGE_STATUSES].join(', ')}`);
      }
      clauses.push('r.status = ?');
      params.push(options.status);
    }
    params.push(boundedKnowledgeLimit(options.limit));
    return this.db.prepare(`SELECT r.*
      FROM file_knowledge_relation r
      JOIN file_chunk c ON c.id = r.chunk_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY c.ordinal ASC, r.ordinal ASC, r.id ASC
      LIMIT ?`).all(...params).map(knowledgeRowView);
  }

  /**
   * Structured knowledge for exactly one chunk: `{ chunkId, documentId,
   * summary, summaryText, claims, tags, entities, relations }`. `summary` is a
   * record with profile/model/timestamps (or null when no summary was
   * projected); the other arrays use the same shapes as the list APIs.
   * Unknown chunks throw `CHUNK_NOT_FOUND`.
   *
   * When the store is created with `requireOwnerScope: true`, callers must pass
   * a matching `ownerScope` in the options; a missing value throws
   * `OWNER_SCOPE_REQUIRED` and a mismatch is reported as `DOCUMENT_NOT_FOUND`.
   */
  getChunkKnowledge(chunkId, options = {}) {
    assertJobText(chunkId, 'chunkId');
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('options must be an object');
    }
    const ownerScope = options.ownerScope;
    if (this.requireOwnerScope) {
      this._requireExplicitOwnerScope(ownerScope, 'getChunkKnowledge');
    }
    const chunk = this.db.prepare(`SELECT c.id, c.document_id, d.owner_scope
      FROM file_chunk c
      JOIN file_document d ON d.id = c.document_id
      WHERE c.id = ?`).get(chunkId);
    if (!chunk) {
      const error = new Error(`unknown chunk: ${chunkId}`);
      error.code = 'CHUNK_NOT_FOUND';
      throw error;
    }
    this._assertDocumentOwnerScope(
      { id: chunk.document_id, owner_scope: chunk.owner_scope },
      ownerScope,
      'getChunkKnowledge',
    );
    const summaryRow = this.db.prepare(
      'SELECT * FROM file_knowledge_summary WHERE chunk_id = ?'
    ).get(chunkId) ?? null;
    return {
      chunkId,
      documentId: chunk.document_id,
      summary: summaryRow
        ? {
          summary: summaryRow.summary,
          profile: summaryRow.profile,
          model: summaryRow.model,
          created_at: summaryRow.created_at,
          updated_at: summaryRow.updated_at,
        }
        : null,
      summaryText: summaryRow?.summary ?? null,
      claims: this.listKnowledgeClaims(chunk.document_id, { chunkId, ownerScope }),
      tags: this.listKnowledgeTags(chunk.document_id, { chunkId, ownerScope }),
      entities: this.listKnowledgeEntities(chunk.document_id, { chunkId, ownerScope }),
      relations: this.listKnowledgeRelations(chunk.document_id, { chunkId, ownerScope }),
    };
  }

  listAudit(documentId, limit = 100) {
    return this.db.prepare(
      'SELECT * FROM file_audit WHERE document_id = ? ORDER BY id DESC LIMIT ?'
    ).all(documentId, Math.max(1, Math.min(500, Number(limit) || 100)));
  }
}
