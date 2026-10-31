# umem-files

交付说明见 [DELIVERY.md](./DELIVERY.md)，开发过程和主要决策见 [DEVLOG.md](./DEVLOG.md)。

`umem-files` is an independent, local-first file ingestion plugin for umem. It owns its
own SQLite database and content-addressed object directory. The umem core database is not
modified by this package. See [`DELIVERY.md`](DELIVERY.md) for the recommended local layout,
a synthetic receive → parse → enrich → query → purge example, acceptance commands, and the
real Qwen/OCR prerequisites.

The P0 path is intentionally deterministic:

1. copy bytes into an immutable SHA-256 object path;
2. reject macro-enabled and unsandboxed archive formats;
3. parse through a registered adapter;
4. normalize UTF-8 text into locator-preserving blocks;
5. write deterministic chunks and a contentless-delete FTS5 index in one transaction;
6. optionally run the opt-in `enrich` stage and pass only a bounded text chunk to an
   injected enricher such as a local Qwen-compatible endpoint;
7. validate every enrichment evidence field against the source substring before storing it.

The package has no third-party runtime dependency and requires **Node.js 22.5 or newer**
(the first release with `node:sqlite`). The database schema uses FTS5
`contentless_delete` and `contentless_unindexed`, so the runtime SQLite library must support
both features; that baseline is **SQLite >= 3.47**. `FileStore.init()` probes the exact
features in a temporary virtual table before applying the schema and reports a clear error
when either is missing. The acceptance environment is Node 24 with its bundled SQLite
(verified with Node 24.20.0 / SQLite 3.53.4); an older SQLite is rejected even if the Node
version looks new enough.

## Storage layout and derived copies

`storageRoot` is the only directory where the plugin writes object and artifact bytes;
`dbPath` names the SQLite database file, and its parent directory is created if missing. A
committed document normally has these layers:

| Layer | Location / table | Role |
|---|---|---|
| Original object | `file_object` and `<storageRoot>/objects/<aa>/<bb>/<sha256>` | Immutable, exact received bytes. This is the source bytes for parsing. `encrypted`/`key_id` are reserved; P0 writes `encrypted = 0` and `key_id = NULL` (plaintext). |
| Artifact JSON | `file_artifact` and `<storageRoot>/artifacts/<documentId>/<kind>-v<version>.json` | Per-version parser snapshot written in the same commit transaction. It contains `blocks`, `chunks`, locators, and diagnostics, including full normalized block/chunk text. It is a redundant immutable copy, not a separate source of truth. |
| Blocks and chunks | `file_block`, `file_chunk` | Normalized block text plus locator, and deterministic chunk text plus block range/locator. Chunk text is derived from blocks and may overlap the previous chunk. `file_chunk` also stores `enrichment_json` and its status. |
| Search index | `file_chunk_fts` | A contentless FTS5 table. `indexed_text` is a derived token stream (Latin words plus CJK bigrams) built in JavaScript; it is not the original readable text. `search` joins FTS rows back to `file_chunk`. |
| Local vocabulary | `file_synonym_group`, `file_synonym_term` | Owner-scoped, operator-managed synonym/alias/abbreviation/term-variant data. It is read at query time only; entries are never written into documents, chunks, or FTS. |
| Knowledge projection | `file_knowledge_summary`, `file_knowledge_claim`, `file_knowledge_tag`, `file_knowledge_entity`, `file_knowledge_relation` | Derived only from already validated `file_chunk.enrichment_json`. It copies summaries, claims, tags, entities, relations, and evidence snippets for querying; it is not an independent source and is replaced/deleted with the chunk's enrichment. |
| Audit | `file_audit` | Redacted status, digest, size/type, actor, reason, and counts. It does not store source text or file names. |

Therefore original or derived text can exist in several places at once: the immutable
original object, the artifact JSON, `file_block`, `file_chunk`, the knowledge evidence
columns, and the derived FTS token stream. Do not describe the original as living only in
chunks or FTS, and do not treat the artifact or knowledge tables as a smaller secure copy.
Purge removes the database rows and managed files, but it is not a secure erase: WAL files,
backups, filesystem snapshots, and copies made outside `storageRoot` must be handled by the
deployment.

OCR is deliberately an injection boundary, not a bundled feature. The package does not
install, download, discover, or call Tesseract/PaddleOCR/Qwen-VL or any other engine, and
`createFilePlugin` never enables OCR automatically. The parser factory in
[`OCR adapter boundary`](#ocr-adapter-boundary) accepts caller-injected `ocr` and `rasterize`
functions; without them, image/PDF OCR stays unimplemented. No OCR path uploads bytes to an
external service.

```js
import { createFilePlugin } from './src/index.js';

const files = createFilePlugin({
  dbPath: './state/umem-files.db',
  storageRoot: './state/umem-files-objects',
});

const result = files.ingestText({
  originalName: 'synthetic-policy.txt',
  sensitivity: 3,
  text: '这是仅用于测试的合成文档。',
});

console.log(files.search('合成文档'));
files.close();
```

`createFilePlugin(options)` is the stable delivery entry point. It returns `store` plus
bound wrappers for receive/ingest, parser registration, parse/enrich stage handlers, job
lifecycle, `search`, knowledge queries, and purge:

```js
const files = createFilePlugin({ dbPath, storageRoot });

files.registerParser(parserDefinition);          // chainable wrapper around the registry
const parse = files.createParseHandler();         // bound parse stage handler
const enrich = files.createEnrichHandler({ enricher });
files.search('合成文档');
files.listKnowledgeClaims(documentId, { status: 'active' });
files.purgeDocument(documentId, { actor: 'operator' });
```

The wrappers are additive; importing `FileStore` and the handler/parser factories directly
from the package entry remains supported. `createParseHandler` accepts no options because
the wrapper already binds the plugin's store.

## Local synonym, alias, and term-variant expansion

The plugin can expand an FTS query with a local vocabulary that is maintained by the
application or an operator. This is deterministic lookup data, not an embedding index and
not automatic model output. Expansion is opt-in so the legacy `search(query)` call keeps its
existing FTS-only behavior:

```js
files.registerSynonymGroup({
  groupId: 'education-projects',
  ownerScope: 'tenant-a',
  language: 'zh',
  domain: 'education',
  terms: [
    { term: '大学生创新项目', weight: 1 },
    { term: '大创项目', weight: 0.7 },
    { term: '创新创业项目', weight: 0.5 },
  ],
});

files.search('大学生创新项目', {
  ownerScope: 'tenant-a',
  expandSynonyms: true,
  maxSynonymGroups: 20,
  maxSynonymTerms: 50,
});
```

`registerSynonymGroup` replaces all terms for the same `(ownerScope, groupId)` and increments
the version when one is not supplied. `deleteSynonymGroup`, `getSynonymGroup`,
`listSynonymGroups`, and `expandSynonyms` are also available on `FileStore` and the plugin
wrapper (`upsertSynonymGroup`, `replaceSynonymGroup`, `expandQuery`, and `listSynonyms` are
compatibility aliases). A group has `ownerScope`, optional `language`/`domain`, `status`,
version/timestamps, and normalized NFC/case-folded terms with weights in `(0, 1]`. Repeated
terms and repeated aliases across groups are de-duplicated deterministically. The original
query variant has priority `1`; synonym variants sort below it by their configured weight,
then by FTS rank and stable document/chunk identifiers. Results are de-duplicated and expose
`match_source`, `match_sources`, `matched_terms`, and `synonym_weight` when expansion is
enabled.

Expansion is bounded by at most 20 groups and 50 synonym terms by default (each option is
bounded again by a hard cap of 100 groups and 200 terms). `language` and `domain` filters
accept an exact group value or a generic NULL value. When `ownerScope` is omitted with the
compatibility mode, only the shared `default` vocabulary is considered; a tenant vocabulary
never changes another tenant's unscoped expansion. With `requireOwnerScope: true`, synonym
registration, listing, lookup, expansion, and expanded search all require an explicit scope.

Terms are restricted plain text: empty values, controls, scripts, external URLs, reserved FTS
characters, and entries longer than 256 characters are rejected. Query text is tokenized and
quoted before it reaches FTS5, so quotes, colons, parentheses, URLs, and script-like query text
cannot become FTS operators. Synonym mutations write redacted `synonym.register`,
`synonym.replace`, or `synonym.delete` rows to `file_audit` (scope, group id, version, and
counts only); query text and source document content are not audited. Purging a document
removes its chunks and search hits but leaves independent vocabulary configuration intact.

This remains lexical FTS5 retrieval. The package still has **no vector/embedding index** and
the local vocabulary does not provide semantic similarity, automatic synonym generation,
cross-document entity resolution, or model-based recall.

## Receive only, then parse through a job

`receiveFile` and `receiveBytes` are the receive-only path. They run the size, macro,
archive/OLE, and MIME checks; write the immutable SHA-256 object; and create a
`file_document` in `received` state. They do not resolve a parser, create an artifact, or
write chunks. The same bytes plus the same `ownerScope` return the existing document with
`deduped: true` instead of creating a second document (an already committed document keeps
its `committed` status).

```js
import {
  FileStore,
  createJobRunner,
  createParseHandler,
} from './src/index.js';

const store = new FileStore({
  dbPath: './state/umem-files.db',
  storageRoot: './state/umem-files-objects',
});

const received = store.receiveFile({
  sourcePath: './fixtures/synthetic-policy.txt',
  originalName: 'synthetic-policy.txt',
  ownerScope: 'default',
});
// { documentId, status: 'received', deduped: false }

store.enqueueJob(received.documentId, 'parse', `parse:${received.documentId}`);

const runner = createJobRunner({
  store,
  handlers: { parse: createParseHandler({ store }) },
});

const parsed = await runner.runOnce();
// { documentId, artifactId, status: 'committed', blockCount, chunkCount, artifactSha256 }

console.log(store.search('synthetic'));
store.close();
```

`receiveBytes({ bytes, originalName?, ownerScope?, sensitivity?, retentionUntil?, metadata? })`
accepts a `Buffer` or `Uint8Array`; `receiveFile` reads `sourcePath` locally. Both return
`{ status: 'rejected', reason, documentId: null }` for macro-enabled or archive/OLE input,
and `receiveFile` throws when the file exceeds `maxBytes`.

`createParseHandler({ store })` returns an async `parse` handler. It reads the document
metadata and original bytes from the local object directory, resolves the parser from the
store's current registry, awaits the parser result, validates it, and calls
`commitParsedDocument`. The handler receives the runner's frozen `(job, context)` and never
gets the store, SQLite handle, or a raw object path from the context. A successful commit
returns the artifact id and block/chunk counts. Because this handler is async, `runOnce()`
returns a promise for parse jobs even when the registered parser function is synchronous;
`await` it. Other synchronous handlers keep `runOnce()` synchronous.

If the document's MIME type or extension has no parser, the handler marks the document
`rejected` with `UNSUPPORTED_PARSER` and blocks the job with error code
`UNSUPPORTED_PARSER` (manual action: register a parser, then run a new parse job). Parser
and IO failures become `PARSER_FAILED`, `OBJECT_READ_FAILED`, or `PARSE_COMMIT_FAILED` job
errors. Persisted job detail contains document metadata only; parser messages, stacks, and
raw file bytes are never copied into `error_json`.

## Semantic enrichment (`enrich` stage)

`createEnrichHandler({ store, enricher, maxChunks? })` is the optional semantic enrichment
step. It never creates or calls a model by itself: the caller must inject an async
`enricher`. The plugin's default wiring does not call Qwen, open a socket, or read a PDF.

```js
import {
  createEnrichHandler,
  createJobRunner,
} from './src/index.js';

// Offline synthetic enricher used by the tests. No network request is made.
const syntheticEnricher = async ({ text, locator, documentId, chunkId }) => ({
  summary: 'synthetic summary',
  tags: ['synthetic', 'offline'],
  facts: [{
    text: 'synthetic fact',
    evidence: text.slice(0, 12), // must be an exact substring of this chunk
    confidence: 0.9,
  }],
});

store.enqueueJob(documentId, 'enrich', `enrich:${documentId}`);
const runner = createJobRunner({
  store,
  handlers: {
    enrich: createEnrichHandler({
      store,
      enricher: syntheticEnricher,
      maxChunks: 10, // optional cap for this run
    }),
  },
});

const outcome = await runner.runOnce();
// { documentId, processed: 1, succeeded: 1, failed: 0 }
```

Behavior:

- Only a `committed` document is enriched. A `received`, `processing`, `rejected`, `failed`,
  or missing document blocks the job with `DOCUMENT_NOT_READY` or `DOCUMENT_NOT_FOUND`.
- Chunks with `enrichment_status = 'pending'` are selected in ordinal order. `maxChunks`
  caps how many are processed in one run; the rest stay pending for a later job.
- The enricher receives exactly `{ text, locator, documentId, chunkId }` per chunk. It never
  receives the store, the SQLite handle, the full document row, or a raw object path.
- The returned enrichment is validated against the chunk text before storage: every fact
  `evidence` value must be an exact source substring. Valid results are written with
  `enrichment_status = 'succeeded'` (summary, tags, and facts/evidence are retained).
- If the enricher throws or returns invalid evidence, that chunk is marked `failed` and the
  job fails with the machine code `ENRICH_FAILED`. The persisted `error_json` contains only
  ids and counts; the chunk text, model message, payload, and raw error detail are never
  copied into it.
- When no chunk is pending, the handler returns
  `{ documentId, processed: 0, succeeded: 0, failed: 0 }` without calling the enricher, so a
  repeated enrich job does not regenerate existing enrichment.

A real local Qwen model requires an explicit `createQwenEnricher` injection. Nothing in
`createFilePlugin` calls it automatically:

```js
import { createEnrichHandler, createQwenEnricher } from './src/index.js';

const enricher = createQwenEnricher({
  endpoint: 'http://127.0.0.1:8000/v1/chat/completions',
});
const enrich = createEnrichHandler({ store, enricher });
```

`createFilePlugin` also exposes a convenience wrapper, still with no model by default:

```js
const files = createFilePlugin({ dbPath, storageRoot });
const enrich = files.createEnrichHandler({ enricher: syntheticEnricher, maxChunks: 10 });
```

## Enrichment observability

`getEnrichmentSummary(documentId)` is a read-only, deterministic view of one document's
enrichment progress. It reads only `file_chunk.enrichment_status` and returns
`{ documentId, total, pending, succeeded, failed, needsReview, failedChunkIds }`.
`failedChunkIds` contains chunk ids only (never chunk text), ordered by chunk ordinal.

```js
const summary = files.getEnrichmentSummary(documentId);
// {
//   documentId,
//   total: 3,
//   pending: 1,
//   succeeded: 1,
//   failed: 1,
//   needsReview: 0,
//   failedChunkIds: ['<artifactId>:chunk:1'],
// }
```

The same method is available on `FileStore` and through `createFilePlugin`. An unknown
document throws an error with code `DOCUMENT_NOT_FOUND`; it never returns an all-zero
summary. A known document with no chunks returns zeros. `total` counts every chunk, while
the schema's `skipped` state is not one of the four named buckets. `summarizeEnrichment(
documentId, rows)` is also exported for pure, unit-level use.

## P0 knowledge projection (`file_knowledge_*`)

The P0 knowledge layer is a deterministic projection of an already validated
`file_chunk.enrichment_json`. There is no second model call and no new source of truth:

```text
validated enrichment {
  summary, tags[], facts[{text,evidence,confidence}],
  entities?[{name,type,evidence,confidence}],
  relations?[{subject,predicate,object,evidence,confidence}]
}
        │
        ├── file_chunk.enrichment_json / enrichment_status   (unchanged API)
        │
        └── one transaction in updateEnrichment:
              file_knowledge_summary   (one row per chunk)
              file_knowledge_claim     (one row per fact, status='active')
              file_knowledge_tag       (one row per normalized tag)
              file_knowledge_entity    (one row per optional entity)
              file_knowledge_relation  (one row per optional relation)
```

The projection tables are:

- `file_knowledge_summary`: `chunk_id` (primary key, FK cascade), `document_id`, summary
  text, optional `profile`/`model`, and timestamps.
- `file_knowledge_claim`: `id`, `document_id`, `chunk_id`, fact `ordinal`, `claim_text`,
  exact `evidence_text`, `evidence_sha256`, `confidence`, `locator_json` inherited from the
  chunk, optional `profile`/`model`, `status` (`active`/`needs_review`/`withdrawn`), and
  timestamps.
- `file_knowledge_tag`: `id`, `document_id`, `chunk_id`, the original `tag`,
  `tag_normalized` (Unicode NFC + trim + deterministic lower-case/casefold), optional
  `profile`/`model`, and `created_at`. A `(chunk_id, tag_normalized)` uniqueness rule
  prevents duplicate tag keys while keeping the first original spelling.
- `file_knowledge_entity`: `id`, `document_id`, `chunk_id`, entity `ordinal`, the original
  `name`, `name_normalized` (same deterministic key as tags), `entity_type`, exact
  `evidence_text`, `evidence_sha256`, `confidence`, inherited `locator_json`, optional
  `profile`/`model`, `status`, and timestamps.
- `file_knowledge_relation`: `id`, `document_id`, `chunk_id`, relation `ordinal`, the
  original `subject`/`predicate`/`object`, normalized `subject_normalized`/
  `predicate_normalized`/`object_normalized`, exact `evidence_text`, `evidence_sha256`,
  `confidence`, inherited `locator_json`, optional `profile`/`model`, `status`, and
  timestamps.

Entities and relations are optional per chunk. When present they must be arrays of flat
objects and pass the same bounded validation as Qwen output (at most 50 items each,
non-empty and length-bounded text, finite confidence, and evidence that is an exact source
substring). A malformed or unsafe item invalidates the whole chunk projection, so no
partial structured data is stored. `listKnowledgeEntities` filters by chunk, status,
normalized `name`, and exact `type`; `listKnowledgeRelations` filters by chunk, status, and
normalized `subject`/`predicate`/`object`.

`updateEnrichment` replaces the chunk's old projection before inserting the new one in the
same SQLite transaction, so retrying a chunk is idempotent. A `failed`, `needs_review`,
`skipped`, or otherwise non-`succeeded` status deletes the old projection, including entity
and relation rows; it never leaves a stale `active` row behind. Projection only happens for
a `succeeded` value whose facts still have exact-substring evidence, so unverified data
cannot enter the knowledge tables. `evidence_sha256` uses the same `textHash`/SHA-256
utility as other text digests.

Optional provenance is passed through `updateEnrichment` and `createEnrichHandler`:

```js
const enrich = createEnrichHandler({
  store,
  enricher,
  profile: { profile: 'local-qwen@1', model: 'Qwen2.5-7B-Instruct' },
  // or: profile: 'local-qwen@1', model: 'Qwen2.5-7B-Instruct'
});

store.updateEnrichment(chunkId, enrichment, {
  status: 'succeeded',
  profile: 'local-qwen@1',
  model: 'Qwen2.5-7B-Instruct',
});
```

Read APIs return structured rows only; they never return `file_chunk.text` or the raw
enrichment JSON:

```js
const claims = files.listKnowledgeClaims(documentId, { status: 'active', limit: 50 });
// [{ id, document_id, chunk_id, ordinal, claim_text, evidence_text,
//    evidence_sha256, confidence, locator, profile, model, status, ... }]

const tags = files.listKnowledgeTags(documentId, { chunkId, tag: 'Policy' });
// [{ id, document_id, chunk_id, tag, tag_normalized, profile, model, created_at }]

const entities = files.listKnowledgeEntities(documentId, {
  name: 'Alice', type: 'person', status: 'active',
});
// [{ id, document_id, chunk_id, ordinal, name, name_normalized, entity_type,
//    evidence_text, evidence_sha256, confidence, locator, profile, model, status, ... }]

const relations = files.listKnowledgeRelations(documentId, {
  subject: 'Alice', predicate: 'works at', object: 'Acme Corp',
});
// [{ id, document_id, chunk_id, ordinal, subject, predicate, object,
//    subject_normalized, predicate_normalized, object_normalized,
//    evidence_text, evidence_sha256, confidence, locator, profile, model, status, ... }]

const knowledge = files.getChunkKnowledge(chunkId);
// {
//   chunkId,
//   documentId,
//   summary: { summary, profile, model, created_at, updated_at } | null,
//   summaryText: string | null,
//   claims: [...],
//   tags: [...],
//   entities: [...],
//   relations: [...],
// }
```

Unknown documents throw `DOCUMENT_NOT_FOUND`; an unknown chunk throws `CHUNK_NOT_FOUND`.
Document scoping is explicit in every query, and `ON DELETE CASCADE` removes knowledge rows
when their document or chunk is deleted. `normalizeKnowledgeTag(value)` and
`normalizeKnowledgeName(value)` are exported for callers that need the exact keys used by
storage.

## Owner scope and multi-tenant reads

`ownerScope` is an application-level partition key, not authentication. The default
`FileStore` keeps the original compatibility behavior: `search` and the knowledge APIs may
omit `ownerScope`, in which case they do not filter by it, and `receive`/`ingest` default to
`'default'`.

For a multi-tenant deployment, create the store with `requireOwnerScope: true`:

```js
const store = new FileStore({
  dbPath,
  storageRoot,
  requireOwnerScope: true,
});

store.search('policy', { ownerScope: 'tenant-a' }); // required
// store.search('policy');                          // throws OWNER_SCOPE_REQUIRED
store.listKnowledgeClaims(documentId, { ownerScope: 'tenant-a' });
store.getChunkKnowledge(chunkId, { ownerScope: 'tenant-a' });
```

For the shared team entry point, prefer the guard-rail factory; it always enables
`requireOwnerScope` and rejects an explicit attempt to turn it off:

```js
import { createTeamFilePlugin } from './src/index.js';

const files = createTeamFilePlugin({
  dbPath: './state/team-files.db',
  storageRoot: './state/team-files-objects',
});
```

With `requireOwnerScope: true`:

- `search` requires a non-empty explicit `ownerScope` and always adds
  `d.owner_scope = ?` to the query. A missing/blank value throws the stable code
  `OWNER_SCOPE_REQUIRED`.
- `registerSynonymGroup`, `deleteSynonymGroup`, `listSynonymGroups`,
  `getSynonymGroup`, and `expandSynonyms` apply the same explicit-scope rule. In compatibility
  mode, an omitted scope uses only the shared `default` vocabulary for expansion; it never
  combines tenant vocabularies.
- `listKnowledgeClaims`, `listKnowledgeTags`, `listKnowledgeEntities`,
  `listKnowledgeRelations`, and `getChunkKnowledge` require a matching `ownerScope` in their
  options. A missing/blank value throws `OWNER_SCOPE_REQUIRED`; a document owned by another
  scope is reported as `DOCUMENT_NOT_FOUND`, so a caller cannot distinguish another tenant's
  document id from a nonexistent one.
- `receiveBytes`/`receiveFile`/`ingestText`/`ingestFile` still accept the `'default'`
  fallback. That is only a convenience for single-tenant use: a multi-tenant application
  **must** pass an explicit `ownerScope` on every ingest, otherwise all such documents land
  in the shared `default` partition.
- `requireOwnerScope` must be a boolean; any other value throws `TypeError` at construction.
  Enabling it is opt-in, so existing callers keep working unchanged.

The checks are enforced in `FileStore`; the `createFilePlugin` wrappers pass the same options
through. They do not replace authentication or OS/application access control, and they do not
change deduplication: deduplication remains scoped by `(object_sha256, owner_scope)`.

## P0 non-goals and limits

P0 deliberately stops at per-chunk projection. The implemented projection is
`summary`/`tag`/`claim`/`entity`/`relation`; it is not an entity-resolution, knowledge-graph,
or semantic-search layer.

- **No real OCR engine.** OCR remains a caller-injected local adapter boundary
  (`createOcrTextParser`). The package does not bundle, install, discover, download, or call
  Tesseract/PaddleOCR/Qwen-VL, and does not auto-route images or scanned PDFs to OCR.
- **No cross-document entity resolution or merge.** Entity and relation rows stay scoped to
  one chunk; equal-looking names in different chunks or documents are separate rows.
- **No conflict resolution.** Contradictory claims are retained as separate rows; there is
  no truth maintenance, claim-to-claim graph, or automatic `needs_review` arbitration.
- **No vector/embedding layer.** Retrieval is the deterministic FTS5 index described above,
  not semantic similarity. An external embedding store is out of scope.
- **No default encryption or SQLite key management.** P0 writes plaintext SQLite data and
  plaintext object/artifact files. The `file_object.encrypted`/`key_id` columns are reserved
  and are not populated or enforced; key rotation, key custody, and encrypted-at-rest
  storage are deployment responsibilities (for example OS/volume encryption).
- **No automatic scheduler or timer.** Parse/enrich jobs and retention purge are manual,
  caller-driven operations. There is no background worker, retry loop, or fencing token.
- **Not a permission system.** `sensitivity`/`ownerScope` filter search and scope dedupe;
  `requireOwnerScope: true` adds an explicit tenant-bound read guard, but none of these
  encrypt data, authenticate users, or replace OS/application access control. Multi-tenant
  ingest callers must still bind an explicit `ownerScope` rather than relying on `'default'`.


## Retention and explicit purge

`file_document.retention_until` is an optional epoch-millisecond timestamp. It is
metadata only: there is no timer, background scheduler, or automatic deletion.
`NULL` means "no automatic retention purge". A document is eligible for the batch
helper only when `retention_until <= now` and its status is not already `deleted`.

`purgeDocument(documentId, { actor?, reason? })` is the explicit hard-delete API:

```js
const purged = files.purgeDocument(documentId, {
  actor: 'retention-worker',
  reason: 'retention_expired',
});
// {
//   documentId,
//   status: 'purged',
//   objectSha256,
//   objectDeleted: true,
//   objectFileDeleted: true,
//   artifactCount: 1,
//   artifactFilesDeleted: 1,
//   chunkCount: 1,
//   knowledgeRowCount: 7,
// }

const batch = files.purgeExpiredDocuments({
  now: Date.now(),
  actor: 'retention-worker',
  limit: 100,
});
// { now, count, documents: [{ documentId, status: 'purged' }] }
```

Behavior and safety rules:

- Only an existing document is purged. Unknown ids and a repeated purge throw an
  error with the stable code `DOCUMENT_NOT_FOUND`; no tombstone is kept outside
  the audit trail.
- The operation removes artifacts, blocks, chunks (including their FTS rows),
  summary/tag/claim/entity/relation projections, jobs, and the `file_document`
  row. A purged document therefore disappears from `search` immediately.
- The original SHA-256 object row and file are removed only when no other
  `file_document` references that digest. A shared object stays until the last
  referencing document is purged.
- Every purge appends a redacted `purge` audit row with `document_id = NULL`.
  The audit contains the actor, outcome, object digest, MIME type, byte size,
  reason, and derived-row counts only. It never contains source text, the
  original file name, metadata, chunk text, or model output.
- Storage paths are resolved and checked against `storageRoot` before any row or
  file is changed. An absolute path or `..` traversal fails closed with
  `STORAGE_PATH_ESCAPE`. An artifact path that aliases a source object fails
  with `STORAGE_PATH_CONFLICT`, so artifact cleanup can never unlink an object
  still referenced by another document. A file that is already missing is
  ignored (`ENOENT`), so retrying during a partial filesystem cleanup is safe.
- `purgeExpiredDocuments` selects at most `limit` rows in retention/created
  order (default 100, maximum 1000), calls the same per-document logic, and
  returns only ids, statuses, and a count. Rows with `retention_until = NULL`
  and rows already marked `deleted` are never selected automatically.
- Purge is irreversible. Take a backup of both the SQLite database and object
  directory before bulk retention runs, and call the batch API from your own
  controlled maintenance job. An error while purging one document propagates;
  documents already purged in that call stay purged.

## Import job lifecycle (`file_job`)

`FileStore` also exposes a minimal, synchronous, testable lifecycle for import stages.
It never starts a worker thread or timer, never performs network access, and does not add a
dependency. The caller decides when to enqueue, claim, retry, or finish a job.

```js
const job = store.enqueueJob(documentId, 'parse', 'import:doc-1:parse'); // queued
const claimed = store.claimNextJob({ now: Date.now(), leaseMs: 30_000 });
if (claimed) {
  try {
    // Run one bounded, synchronous stage step here.
    store.completeJob(claimed.id);
  } catch (error) {
    store.failJob(claimed.id, {
      errorCode: 'PARSE_FAILED',
      detail: { message: error.message },
      retryable: false,
    });
  }
}
```

`getJob(jobId)` returns the stored row (`snake_case` columns such as `lease_until` and
`attempts`) or `null`. `listJobs({ documentId?, stage?, status?, limit? })` returns rows in
queue order (`created_at`, then insertion order). `claimNextJob` returns `null` when no job
is eligible.

Transitions:

| From | Call | To | Rules |
|---|---|---|---|
| — | `enqueueJob(documentId, stage, idempotencyKey)` | `queued` | The key is unique. Repeating the same key/document/stage returns the existing row; reusing a key with another document or stage throws `IDEMPOTENCY_KEY_CONFLICT`. Unknown documents throw. |
| `queued`, or `running` with `lease_until <= now` | `claimNextJob({ now, leaseMs })` | `running` | Runs in a `BEGIN IMMEDIATE` transaction, increments `attempts`, and sets `lease_until = now + leaseMs`. Live leases and terminal jobs are never claimed. An expired lease is reclaimed rather than duplicated. |
| `running` | `completeJob(jobId)` | `succeeded` | Clears `lease_until` and error fields. Any other source status throws `INVALID_JOB_TRANSITION`. |
| `running` | `failJob(jobId, { errorCode, detail, retryable, blocked })` | `queued`, `failed`, or `blocked` | `retryable: true` requeues; `retryable: false` is terminal `failed`; `blocked: true` is terminal `blocked` (manual review/environment gate). Stores `error_code` and `error_json` from `detail`. Any other source status throws `INVALID_JOB_TRANSITION`. Unknown jobs throw. |

A new claim clears the previous error fields. A retryable failure keeps its error until the
next claim; terminal `failed`/`blocked` jobs retain theirs. Leases are advisory in this
single-process slice: there is no fencing token, so callers must not run two workers against
the same store unless they accept that boundary. State changes are synchronous SQLite writes;
there is no background scheduler and no automatic retry loop.

## Manual job runner (`createJobRunner`)

`createJobRunner({ store, handlers, now, leaseMs })` is the optional one-shot layer above the
job lifecycle. It stays manual: `runOnce()` makes at most one claim, runs one handler, and
returns. It never starts a scheduler, timer, worker thread, or network request.

```js
import { createFilePlugin, createJobRunner } from './src/index.js';

const files = createFilePlugin({
  dbPath: './state/umem-files.db',
  storageRoot: './state/umem-files-objects',
});

const runner = createJobRunner({
  store: files.store,
  now: Date.now,
  leaseMs: 30_000,
  handlers: {
    parse(job, context) {
      const document = context.read.getDocument(job.document_id);
      if (!document) {
        const error = new Error('synthetic missing document');
        error.code = 'DOCUMENT_NOT_FOUND';
        error.detail = { documentId: job.document_id };
        throw error;
      }
      return { documentId: document.id, status: 'parsed' };
    },
    enrich: {
      handle(job, context) {
        return { chunkCount: context.read.listChunks(job.document_id).length };
      },
      retryable: true,
    },
  },
});

const outcome = runner.runOnce();
if (outcome === null) {
  // No queued job and no expired lease was eligible.
}
```

`runOnce()` returns:

- `null` when `claimNextJob` has nothing eligible;
- the handler's return value after `completeJob` succeeds (including `undefined`);
- the updated job row (`status` is `queued`, `failed`, or `blocked`) when the stage has no
  handler or the handler throws.

Handlers receive `(job, context)`. `context` is frozen and contains only `jobId`,
`documentId`, `stage`, `attempts`, `now`, `leaseMs`, and a frozen `read` facade
(`getDocument`, `getJob`, `listJobs`, `listChunks`, `search`, `listAudit`). It never contains
the store or the SQLite handle. Sync handlers keep `runOnce()` synchronous; if a handler
returns a promise, `runOnce()` returns a promise and still performs `completeJob` or
`failJob` in that promise chain.

Failure mapping:

- No handler for `job.stage`: terminal `blocked` with `HANDLER_NOT_FOUND`; detail is
  `{ stage }`.
- `error.errorCode` or `error.code` is persisted only when it matches
  `^[A-Z][A-Z0-9_]{0,63}$`. Otherwise a handler descriptor's `errorCode` is used, then
  `HANDLER_FAILED`.
- `error.retryable === true` requeues; `error.blocked === true` blocks; otherwise the job is
  terminal `failed`. Descriptor defaults (`retryable`/`blocked`) apply only when the thrown
  error does not set them, and `blocked` wins.
- Only a sanitized `error.detail` is persisted. The error message and stack are never copied
  automatically, and content-like keys (`text`, `content`, `body`, `message`, `stack`,
  `raw`, `payload`, and similar) are dropped. Strings, depth, key counts, and array lengths
  are bounded.

`handlers` may be an object or a `Map`. Function values and descriptor values
(`{ handle, retryable?, blocked?, errorCode? }`) are both accepted. Invalid handlers, bad
flags, bad error codes, and non-object handler collections throw `TypeError` at creation or
at `registerHandler(stage, handler)`. Late registration is allowed and replaces an existing
stage:

```js
runner.registerHandler('parse', async (job, context) => ({ id: job.id }));
runner.hasHandler('parse'); // true
runner.listStages();        // ['parse', 'enrich']
```

A retryable failure does not sleep or loop. The caller decides when to call `runOnce()` again.
Leases remain advisory and there is no fencing token.

## Parser adapter contract

The default registry only knows UTF-8 text (`.txt`, `.md`, `.csv`, `.json`). Any other
format, including PDF, stays `rejected` with reason `UNSUPPORTED_PARSER` until a parser
is registered for its MIME type or extension.

```js
store.registerParser({
  name: 'synthetic-markup',       // optional; default "custom"
  version: '2',                   // optional; default "1"
  mime: 'application/x-umem-synthetic',
  extensions: ['.demo'],          // normalized to lowercase with a leading dot
  parse({ bytes, fileName, mime, documentId }) {
    return {
      // parserName/parserVersion are optional and fall back to name/version above.
      blocks: [
        {
          ordinal: 0,
          blockType: 'heading',
          text: 'Synthetic heading',
          locator: { page: 1, section: 'intro' },
          metadata: { synthetic: true },
        },
      ],
      diagnostics: { extractor: 'synthetic' },
    };
  },
});
```

Registration rules:

- `parse` must be a function, and the definition must include a MIME type or at least
  one extension. A definition may use `mime` (single) or `mimes` (array); all normalized
  MIME types are registered.
- MIME types and extensions are matched case-insensitively. A later registration for the
  same MIME or extension replaces the earlier one.
- `parse` is called with `{ bytes, fileName, mime, documentId }`. It may return
  `{ blocks, diagnostics? }` directly or a promise; `createParseHandler` awaits the result
  before validation and commit. The synchronous `ingestFile` path still requires a
  synchronous parser function.
- Each block requires a string `text`; optional `locator`/`metadata` must be plain objects
  and `ocrConfidence` must be in `[0, 1]`.
- Invalid parser output throws before an artifact or chunk is committed.
- Block locators and parser diagnostics are persisted in the versioned artifact; chunk
  locators retain the contributing block locators.

## PDF adapter boundary

No PDF library is bundled, installed, resolved, or downloaded by this package, and the
umem main process never downloads dependencies. Without a registered adapter, a PDF is
recorded as `UNSUPPORTED_PARSER`. Do not add a network download or an unpinned PDF
dependency to the plugin.

PDF.js is an optional, caller-injected local dependency. The caller supplies a module that
already exists in its deployment and exposes `getDocument`; `createPdfJsTextParser` checks
for that function and throws when it is missing. A real deployment is responsible for
providing and isolating the module; the plugin never imports a machine-specific path.

```js
import { createPdfJsTextParser } from './src/index.js';

// The caller resolves its own already-installed local module.
const pdfjs = await import('pdfjs-dist');

store.registerParser(createPdfJsTextParser({
  pdfjs,
  name: 'local-pdfjs',
  version: '1',
  // Optional block granularity: 'page' (default) or 'paragraph' for a KB.
  blockMode: 'paragraph',
  // Optional resource limits. Defaults: 2,000 pages, 1,000,000 chars/page,
  // 20,000,000 cumulative chars, and 200,000 blocks.
  maxPages: 2_000,
  maxPageTextChars: 1_000_000,
  maxTextChars: 20_000_000,
  maxBlocks: 200_000,
  // Optional, local-only PDF.js document options. Omit them to use PDF.js defaults.
  documentOptions: {
    standardFontDataUrl: './vendor/pdfjs/standard_fonts/',
    cMapUrl: './vendor/pdfjs/cmaps/',
    cMapPacked: true,
    useSystemFonts: false,
    disableFontFace: true,
  },
}));
```

`blockMode` is optional and accepts exactly `'page'` or `'paragraph'`; any other value
throws at parser creation. `'page'` is the default and keeps the original behavior and
locator shape.

- `'page'`: one text block per page, in page order, including an empty-text block for a
  blank page. Locator: `{ fileName, page }`.
- `'paragraph'`: finer, non-empty blocks for knowledge-base ingestion. `hasEOL` ends a
  line, so an empty or whitespace-only line is a paragraph boundary. Consecutive
  non-empty lines inside a blank-line-separated paragraph are joined with `\n`. If a page
  has no internal blank-line boundary, each non-empty line becomes its own block, so a
  multi-line page is never collapsed into one block. A blank page produces no block.
  Locators are 1-based within the page:
  `{ fileName, page, paragraph, lineStart, lineEnd }`. `paragraph` counts emitted blocks
  on that page in reading order, and `lineStart`/`lineEnd` refer to the extracted line
  positions, including blank lines.

Resource limits are positive-integer options with bounded defaults:

- `maxPages` (default 2,000) is checked immediately after `pdfDocument.numPages` is known,
  before any page is fetched. Exceeding it throws `PDF_PAGE_LIMIT_EXCEEDED`.
- `maxPageTextChars` (default 1,000,000) bounds one page's emitted text.
  `maxTextChars` (default 20,000,000) bounds cumulative emitted text. Exceeding them
  throws `PDF_PAGE_TEXT_LIMIT_EXCEEDED` or `PDF_TEXT_LIMIT_EXCEEDED`.
- `maxBlocks` (default 200,000) bounds emitted blocks; it is mainly useful in
  `'paragraph'` mode and throws `PDF_BLOCK_LIMIT_EXCEEDED`.
- A limit failure is fail-closed: the adapter throws before returning any `blocks`, so no
  partial artifact is committed. Error and diagnostics messages contain page counts or
  character counts only, never source text. `cleanup`/`destroy` still run in `finally`.
  Invalid (zero, negative, fractional, non-integer, or non-number) overrides throw
  `TypeError` when the parser is created.

`documentOptions` is a small whitelist, not a general PDF.js options pass-through. Only
`standardFontDataUrl`, `cMapUrl`, `cMapPacked`, `useSystemFonts`, and `disableFontFace` are
read and forwarded. Fields omitted by the caller stay absent so PDF.js defaults apply; the
adapter never invents a font/CMap path. Unknown fields (`url`, `remote`, `data`, worker
flags, and so on) are ignored, and `data`, `disableWorker`, `useWorkerFetch`, and
`isEvalSupported` remain adapter-owned and cannot be overridden.

`standardFontDataUrl` and `cMapUrl` must be non-empty local path strings. `http:`/`https:`
URLs, protocol-relative (`//host/...`) paths, Windows UNC paths, and `file://host/...`
URLs are rejected when the parser is created, so a misconfiguration cannot silently turn
extraction into a network request. `cMapPacked`, `useSystemFonts`, and `disableFontFace`
must be booleans. Point both resource paths at files that ship with the deployment (for
example a vendored `pdfjs-dist` directory) or leave them out; do not hardcode a
machine-specific absolute path in source.

The adapter uses the async API:

- `getDocument({ data: Uint8Array(bytes), disableWorker: true, useWorkerFetch: false,
  isEvalSupported: false, ...documentOptions })`, then awaits `loadingTask.promise`;
- page text is built from text-content `items.str` and `hasEOL` line breaks. When adjacent
  fragments have no `hasEOL` and no source whitespace between them, a single space is
  inserted only if both boundary characters are ASCII letters/digits (`Hello` + `World`
  becomes `Hello World`). Chinese text and punctuation are left unchanged;
- `blockMode: 'page'` emits one block per page with locator `{ fileName, page }`;
  `blockMode: 'paragraph'` emits the finer blocks and 1-based paragraph locators described
  above;
- the result contains `blocks`, top-level `pageCount`/`textFound`, and `diagnostics`
  (`format`, `pageCount`, `textFound`, `adapter`, `blockMode`, `blockCount`, and
  `emptyPageCount`). Diagnostics never contain extracted text;
- `blockCount` is the number of emitted blocks. In `'page'` mode it includes blank-page
  blocks for compatibility; in `'paragraph'` mode it counts only non-empty blocks.
  `emptyPageCount` counts pages with no non-whitespace text in either mode;
- `cleanup` and `destroy` run in `finally`, so a failed parse still releases PDF.js
  resources.

`'paragraph'` mode is a deterministic structural pass, not visual layout recovery. PDF.js
provides text items and `hasEOL`, not complete glyph coordinates, columns, or table
structure. Multi-column pages and tables can still interleave lines or split them into
unexpected paragraphs; headers, footers, hyphenated line breaks, and indentation-based
paragraph starts are not reconstructed. Treat the blocks as a first pass and post-process
when reading order or table structure matters. Real deployments should verify the chosen
mode against their own synthetic and non-sensitive samples.

The adapter itself performs no download and has no fallback remote URL. It reads only the
injected local module and, when configured, the local font/CMap paths supplied by the
caller. Keeping those paths inside the deployment gives a no-network text-extraction path;
if a resource is missing locally, the parse fails instead of fetching it from the internet.

The synchronous `createTextPdfParser` remains available for an already-installed extractor
that returns a string, a page array, or `{ pages, diagnostics }` without a promise. The
synchronous `store.ingestFile` path still rejects an async extractor; async adapters such
as PDF.js must run through `createParseHandler` and the manual job runner.

Textless or image-only/scanned PDFs produce empty page text and commit with
`diagnostics.textFound: false`. Scanned-document OCR is still not implemented; it remains a
separate parser adapter. Tests inject a fake PDF.js API and use only synthetic `%PDF-`
bytes and synthetic page text. They never read a real PDF, require `pdfjs-dist` to be
installed, or perform network access.

## OCR adapter boundary

OCR is a local, caller-injected parser boundary. The plugin does **not** bundle, install,
download, resolve, or call a real OCR engine in P0, and it does not upload bytes or page
images to an external service. `createFilePlugin` does not register OCR by default. A
deployment that has a local Tesseract/PaddleOCR/Qwen-VL-style engine (or a fake in tests)
must inject an `ocr` function and, for non-image input, a `rasterize` function.

```js
import {
  FileStore,
  createJobRunner,
  createOcrTextParser,
  createParseHandler,
} from './src/index.js';

const store = new FileStore({ dbPath, storageRoot });

// Both functions are caller-owned. The plugin never imports an engine or reads
// a file by itself.
store.registerParser(createOcrTextParser({
  name: 'local-ocr',
  version: '1',
  ocr: async ({ bytes, fileName, mime, pageNumber, pageCount }) => {
    // Call the local engine here. Return normal text, not base64 or raw images.
    return {
      pageNumber,
      text: 'synthetic OCR text',
      confidence: 0.9,
      language: 'zh',
      lines: [{ text: 'synthetic OCR text', confidence: 0.9 }],
    };
  },
  rasterize: async ({ bytes, fileName, mime, maxPages }) => {
    // Optional local PDF renderer. Return page images; never fetch them.
    return [Buffer.from('synthetic page image placeholder')];
  },
  maxPages: 50,
  maxPageTextChars: 100_000,
  maxTextChars: 1_000_000,
  maxInputBytes: 20 * 1024 * 1024,
}));
```

Default registration is image-only: MIME `image/png`, `image/jpeg`, `image/webp`,
`image/tiff` and extensions `.png`, `.jpg`, `.jpeg`, `.webp`, `.tif`, `.tiff`. `.pdf` is
**not** mapped automatically, so an OCR parser cannot silently replace the normal text-PDF
adapter. A caller that explicitly wants scanned-PDF OCR must opt in and also acknowledge
that it replaces the PDF selection:

```js
store.registerParser(createOcrTextParser({
  ocr,
  rasterize,
  mimes: ['application/pdf'],
  extensions: ['.pdf'],
  name: 'local-scanned-pdf-ocr',
}));
```

Call contract:

- Image input calls `ocr({ bytes, fileName, mime, pageNumber, pageCount, documentId,
  metadata })` directly once for page 1.
- Non-image input calls `rasterize({ bytes, fileName, mime, documentId, maxPages,
  metadata })`, then calls `ocr` once per page image with a 1-based `pageNumber`.
  `rasterize` may return Buffers/Uint8Arrays, `{ bytes, mime }` page objects, or
  `{ pages | images: [...] }`. Without `rasterize`, non-image input fails with
  `OCR_RASTERIZER_REQUIRED`.
- The OCR function may return a string, a page object with a string `text`, an array of
  page objects, or `{ pages: [...] }`. Per-image OCR must ultimately yield one page.
  Optional `pageNumber` values must be sequential, unique, in range, and match the image
  position; duplicate, descending, or out-of-range values fail with
  `OCR_PAGE_NUMBER_INVALID`.
- Optional `confidence` must be a finite number in `[0, 1]`. Optional `language` is a
  short string. `metadata` may contain only bounded JSON-like data; only the confidence and
  language are retained. Functions, symbols, bigints, undefined values, non-finite numbers,
  class instances, cycles, and oversized objects/strings/arrays are rejected. Optional
  `blocks`/`lines` must be arrays of strings or plain objects with bounded pure data. They
  are validated and counted (`diagnostics.lineCount`/`blockCount`) but are not emitted as
  duplicate index blocks in P0.
- P0 emits one `kind: 'ocr-page'` block per page (also `blockType: 'ocr-page'`), with
  normalized text and locator `{ page, source: 'ocr' }` for direct images or
  `{ page, source: 'ocr', image }` for rasterized page images. Text is normalized with the
  same NFC/control-character/line-ending rules as other parsers.

Limits and failure behavior:

- Defaults: `maxPages: 50`, `maxPageTextChars: 100_000`, `maxTextChars: 1_000_000`,
  `maxInputBytes: 20 MiB`. All can be overridden with positive integers.
- Over-page/over-text/over-input failures use `OCR_PAGE_LIMIT_EXCEEDED`,
  `OCR_PAGE_TEXT_LIMIT_EXCEEDED`, `OCR_TEXT_LIMIT_EXCEEDED`, or `OCR_INPUT_TOO_LARGE`.
  A rasterized page image is also bounded by `maxInputBytes`.
- A missing injection fails with `OCR_NOT_CONFIGURED` (at factory creation) or
  `OCR_RASTERIZER_REQUIRED` (non-image parse). Engine/rasterizer throws become
  `OCR_ENGINE_FAILED`/`OCR_RASTERIZE_FAILED`, and invalid OCR output becomes an `OCR_*`
  machine code. Errors never include source text, page text, raw bytes, or base64, and no
  parser blocks are returned after a failure.
- Diagnostics contain `ocr: true`, `format: 'ocr'`, `source`, `engine`, `engineVersion`,
  `pageCount`, `textFound`, `textChars`, `lineCount`, `blockCount`, a bounded
  `confidenceSummary` (`count/min/max/average`), `needsReview`, and `adapter`. They never
  contain page images or base64.

The parse handler and job runner are unchanged: OCR is async, so register it and use
`createParseHandler`/`createJobRunner` (the synchronous `ingestFile` path still requires a
synchronous parser). Parse failures leave the document `received`, write no chunks/FTS rows,
and persist only the existing safe `PARSER_FAILED` detail.

## DOCX/OOXML adapter boundary

DOCX is not registered by default. The plugin does not bundle, install, resolve, or
download a ZIP library; the caller injects an already-installed JSZip-like module with
`loadAsync(bytes) -> archive` and `archive.file('word/document.xml').async('string')`.
The adapter reads only that main document part. It never follows relationships, external
links, embedded objects, macros, or alternate content.

```js
import {
  FileStore,
  createDocxTextParser,
  createJobRunner,
  createParseHandler,
} from './src/index.js';

// Caller-owned local module. The plugin never imports a machine-specific path.
const zip = (await import('jszip')).default;

const store = new FileStore({ dbPath, storageRoot });
store.registerParser(createDocxTextParser({
  zip,
  name: 'local-docx',
  version: '1',
  // Optional decompressed part limit. Default: 8 MiB.
  maxPartBytes: 8 * 1024 * 1024,
}));

const received = store.receiveBytes({
  bytes: docxBytes, // Buffer/Uint8Array beginning with the ZIP signature
  originalName: 'synthetic-policy.docx',
  ownerScope: 'default',
});
// { documentId, status: 'received', deduped: false }

store.enqueueJob(received.documentId, 'parse', `parse:${received.documentId}`);
const runner = createJobRunner({
  store,
  handlers: { parse: createParseHandler({ store }) },
});
const outcome = await runner.runOnce();
// { documentId, artifactId, status: 'committed', blockCount, chunkCount, artifactSha256 }
```

`detectMime` recognizes a ZIP signature plus `.docx`, `.pptx`, or `.xlsx` as the matching
OOXML MIME, so `receiveBytes({ bytes, originalName: 'x.docx' })` can be stored as `received`
and routed to a registered `.docx` parser. A plain `.zip` or a ZIP renamed to a non-OOXML
extension still returns `ARCHIVE_OR_OLE_REQUIRES_SANDBOX`; macro-enabled extensions such as
`.docm`, `.pptm`, `.potm`, `.xlsm`, and `.xltm` still return `ACTIVE_CONTENT_UNSUPPORTED`.
PPTX, XLSX, and DOCX adapters are separate opt-in parser factories described below.

`createDocxTextParser` is async and fails closed. A missing `word/document.xml`, an
unreadable ZIP, a non-text document part, malformed XML, an unsupported DTD/DOCTYPE
declaration, an unknown entity, or an invalid character reference throws instead of
committing a partial document.

`extractDocxBlocks(xml)` is the pure, synchronous extraction core:

- body `w:p` becomes `heading` when its direct `w:pStyle` value matches `Title` or
  `Heading`/`Heading1`/`Heading 1`, otherwise `paragraph`;
- a simple `w:tbl` becomes one `table-row` block per non-empty `w:tr`, with cell text
  separated by a tab;
- only `w:t` text is read; field instructions (`w:instrText`), deleted text, drawings,
  attributes, and other parts are ignored;
- predefined XML entities and numeric character references are decoded; unknown entities
  and external/DTD entity declarations are rejected;
- locators are 1-based: `{ part: 'word/document.xml', paragraph }` for paragraphs and
  `{ part, table, row, cells: [1, 2, ...] }` for table rows.

`createDocxTextParser({ zip, name?, version?, maxPartBytes? })` defaults to name
`docx-text`, version `1`, MIME
`application/vnd.openxmlformats-officedocument.wordprocessingml.document`, extension
`.docx`, and a **8 MiB** decompressed-part limit.

`maxPartBytes` is checked against the UTF-8 byte length of `word/document.xml` after it is
read. An oversized part throws `DOCX_PART_TOO_LARGE`; the error message contains the part
name and limit only, never XML content. This guard applies to the already-decompressed
part. It is **not** a ZIP compression-bomb defense: a small archive can still expand to a
huge part or many parts inside the injected ZIP library. Deployments must additionally apply
process-level memory/CPU quotas, timeouts, and a container/sandbox boundary when accepting
untrusted OOXML. A plain `.zip`, `.docm`, or other non-OOXML archive remains rejected by the
receive path as before.

## XLSX/OOXML adapter boundary

XLSX is not registered by default either. Like the DOCX adapter, the plugin does not
bundle, install, resolve, or download a ZIP library; the caller injects an already-installed
JSZip-like module with `loadAsync(bytes) -> archive` and
`archive.file(part).async('string')`. Macro-enabled workbook extensions (`.xlsm`, `.xltm`,
`.xlam`, and similar) stay rejected by the receive path as
`ACTIVE_CONTENT_UNSUPPORTED`; a `.xlsx` ZIP is routed to the registered parser by MIME or
extension.

```js
import {
  FileStore,
  createJobRunner,
  createParseHandler,
  createXlsxTextParser,
} from './src/index.js';

// Caller-owned local module. The plugin never imports a machine-specific path.
const zip = (await import('jszip')).default;

const store = new FileStore({ dbPath, storageRoot });
store.registerParser(createXlsxTextParser({
  zip,
  name: 'local-xlsx',
  version: '1',
  // Optional per-part XML size guard. Default: 8 MiB.
  maxPartBytes: 8 * 1024 * 1024,
}));

const received = store.receiveBytes({
  bytes: xlsxBytes, // Buffer/Uint8Array beginning with the ZIP signature
  originalName: 'synthetic-report.xlsx',
  ownerScope: 'default',
});
store.enqueueJob(received.documentId, 'parse', `parse:${received.documentId}`);

const runner = createJobRunner({
  store,
  handlers: { parse: createParseHandler({ store }) },
});
await runner.runOnce();
```

`createXlsxTextParser` is async, like the injected ZIP API and the PDF.js adapter. It reads
only these parts, in order:

- `xl/workbook.xml` (workbook and sheet names, workbook relationship ids);
- `xl/_rels/workbook.xml.rels` (worksheet relationships);
- `xl/sharedStrings.xml` (optional);
- each `xl/worksheets/*.xml` target reached from a worksheet relationship.

Styles, number/date formats, themes, drawings, comments, external links, macros, and all
other parts are deliberately ignored. Styles are not parsed, so dates and other formatted
numbers are emitted as their cached raw value.

The safety boundary is fail-closed:

- XML is parsed by a small non-executing reader. `DOCTYPE`/`ENTITY` declarations, unknown
  named entities, script-like elements (`script`, `iframe`, `object`, `embed`), and
  processing instructions other than one leading XML declaration are rejected. No DTD,
  entity expansion, script evaluation, or external fetch exists.
- Workbook relationships with `TargetMode="External"` are rejected. Worksheet targets must
  resolve to a direct `xl/worksheets/*.xml` part; URL/UNC targets, encoded paths, backslashes,
  `..` traversal, and non-`xl/` parts are rejected before `archive.file()` is called.
- Each XML part is limited by `maxPartBytes` (default 8 MiB). ZIP containers themselves are
  still bounded by the store's `maxBytes`; P0 reads each selected part as one in-memory string
  rather than streaming.
- Missing workbook, missing workbook relationships, missing worksheet, an unknown/missing
  relationship, malformed XML, and an invalid shared-string reference throw errors with
  machine codes (`XLSX_WORKBOOK_MISSING`, `XLSX_WORKBOOK_RELS_MISSING`, `XLSX_SHEET_MISSING`,
  `XLSX_RELATIONSHIP_MISSING`, `XLSX_RELATIONSHIP_UNSUPPORTED`,
  `XLSX_RELATIONSHIP_EXTERNAL`, `XLSX_XML_INVALID`, `XLSX_XML_UNSAFE`,
  `XLSX_SHARED_STRING_INVALID`, and so on). Messages contain part names and structural
  metadata, not cell text or raw XML.
- Worksheet row numbers must be unique and strictly increasing, and both explicit and
  fallback row numbers stay within Excel's `1..1048576` limit. Duplicate, out-of-order,
  or overflowing rows fail with `XLSX_CELL_REFERENCE_INVALID`.
- Formulas are never evaluated. A formula with a cached `<v>` value uses that value; a
  formula without one is kept as a clearly marked inert `[formula] ...` text value, so it is never evaluated and does not look like a live spreadsheet formula.
- Shared strings support plain and rich-text runs; phonetic hints (`rPh`) are ignored.
  Supported cell types are inline strings, shared strings, numbers, booleans, cached formula
  strings, and error values. Unknown types degrade to their cached text instead of throwing.

Blocks use the existing parser contract. Each non-empty row becomes one `table-row` block
with tab-separated cell values; internal empty cells remain empty fields. `blockType` is the
contract field (`kind` is also present as a readable alias). The locator is:

```js
{
  part: 'xl/worksheets/sheet1.xml',
  sheet: '库存',
  sheetIndex: 1,       // 1-based workbook order
  row: 4,              // 1-based row number from r="4" or the sequential fallback
  range: 'C4:E4',      // first through last populated cell in this row
  cells: ['C4', 'E4'], // populated cell addresses only
}
```

The parser result includes diagnostics `format: 'xlsx'`, workbook/relationship/shared-string
part names, `sheetCount`, `rowCount`, `blockCount`, `cellCount`, `sharedStringCount`,
`textFound`, and `adapter`.

P0 is not full Excel fidelity: styles, dates, merged cells, hidden rows/columns, defined
names, tables, charts, pivot tables, encrypted workbooks, chartsheets, and `.xlsb` are out of
scope. It also does not preserve trailing empty cells or row/column spans on their own; use
`range`/`cells` for position. Large workbooks are materialized as strings and blocks, so the
job runner and local limits are the backpressure mechanism.

## PPTX/OOXML adapter boundary

PPTX is not registered by default. As with the DOCX and XLSX adapters, the plugin does not
bundle, install, resolve, or download a ZIP library; the caller injects an already-installed
JSZip-like module with `loadAsync(bytes) -> archive` and
`archive.file(part).async('string')`. Macro-enabled presentations (`.pptm`, `.potm`) are
rejected by the receive path as `ACTIVE_CONTENT_UNSUPPORTED`; a `.pptx` ZIP is routed to the
registered parser by MIME or extension.

```js
import {
  FileStore,
  createJobRunner,
  createParseHandler,
  createPptxTextParser,
} from './src/index.js';

// Caller-owned local module. The plugin never imports a machine-specific path.
const zip = (await import('jszip')).default;

const store = new FileStore({ dbPath, storageRoot });
store.registerParser(createPptxTextParser({
  zip,
  name: 'local-pptx',
  version: '1',
  // Optional per-part XML size guard. Default: 8 MiB.
  maxPartBytes: 8 * 1024 * 1024,
}));

const received = store.receiveBytes({
  bytes: pptxBytes, // Buffer/Uint8Array beginning with the ZIP signature
  originalName: 'synthetic-deck.pptx',
  ownerScope: 'default',
});
store.enqueueJob(received.documentId, 'parse', `parse:${received.documentId}`);

const runner = createJobRunner({
  store,
  handlers: { parse: createParseHandler({ store }) },
});
await runner.runOnce();
```

`createPptxTextParser` is async, like the injected ZIP API. It reads only these parts:

- `ppt/presentation.xml` (the `p:sldIdLst` order and `r:id` references);
- `ppt/_rels/presentation.xml.rels` (relationship ids and targets);
- `ppt/slides/slideN.xml` (one part per referenced slide);
- `ppt/slides/_rels/slideN.xml.rels` (optional; validated and then ignored).

Presentation relationships referenced by `p:sldId` must resolve to `ppt/slides/slideN.xml`.
Other internal presentation relationships (for example slide masters or themes) are
validated as package-internal targets and then ignored. Slide part numbers may be
non-contiguous (`slide2.xml`, `slide5.xml`, `slide9.xml` are fine), but they must be unique,
strictly increasing in presentation order, and within `1..10000`. Duplicate, descending, or
out-of-range numbers fail with `PPTX_SLIDE_DUPLICATE`, `PPTX_SLIDE_ORDER_INVALID`, or
`PPTX_SLIDE_NUMBER_INVALID`. A missing presentation part, missing presentation
relationships, missing referenced slide, or unknown `r:id` is reported with its own machine
code.

The safety boundary is fail-closed:

- XML is parsed by a small non-executing reader. `DOCTYPE`/`ENTITY` declarations, unknown
  named entities, script-like or embedded elements (`script`, `iframe`, `object`, `embed`,
  `oleObj`, `mc:AlternateContent`), and processing instructions other than one leading XML
  declaration are rejected. No DTD, entity expansion, script, macro, formula, or embedded
  object is evaluated.
- Every relationship is classified by `TargetMode` and an exact relationship `Type`
  whitelist. A `TargetMode="External"` relationship is ignored only when its type is
  exactly the transitional or strict OOXML `hyperlink` type. The parser does not read,
  resolve, or fetch the target; it only increments `diagnostics.externalLinksIgnored` and
  sets `diagnostics.needsReview` when any external hyperlink was present. Every other
  external relationship (image, media, layout, master, notes, OLE object, package/embedded
  file, macro, script, or an unknown type) still fails closed with
  `PPTX_RELATIONSHIP_EXTERNAL`. Errors and diagnostics never echo the target URL or source
  XML, and no external URL is visited.
- Relationship targets reached from `p:sldId` must be package-internal
  `ppt/slides/slideN.xml` parts; URL/UNC targets, controls, backslashes, percent-encoded
  paths, query/fragment characters, path traversal, and non-slide targets fail before
  `archive.file()` is called for that target. Other internal presentation relationships
  are validated as package-internal and ignored.
- Optional slide relationships are parsed to validate safety and count ignored external
  hyperlinks. Internal targets must resolve inside `ppt/` to a supported slide resource
  directory (layouts, masters, notes, media, charts, embeddings, diagrams, ink, tags, or
  comments). Layouts, masters, notes, media, charts, SmartArt data, and all other
  referenced parts are never opened or followed.
- Each XML part is limited by `maxPartBytes` (default 8 MiB). The ZIP container itself is
  still bounded by the store's `maxBytes`; P0 reads each selected part as one in-memory string.
- Errors use machine codes (`PPTX_PRESENTATION_MISSING`, `PPTX_PRESENTATION_RELS_MISSING`,
  `PPTX_SLIDE_MISSING`, `PPTX_RELATIONSHIP_MISSING`, `PPTX_RELATIONSHIP_UNSUPPORTED`,
  `PPTX_RELATIONSHIP_EXTERNAL`, `PPTX_SLIDE_PATH_INVALID`, `PPTX_SLIDE_RELS_INVALID`,
  `PPTX_XML_INVALID`, `PPTX_XML_UNSAFE`, `PPTX_PART_TOO_LARGE`, and so on). Messages contain
  part names and structural positions, never text content or raw XML.

Text is extracted from `a:t` runs in shape/paragraph order. Title placeholders (`type="title"`
or `type="ctrTitle"`) become `slide` blocks; other text paragraphs become `text` blocks.
Simple `a:tbl`/`a:tr`/`a:tc` tables become one `table` block per non-empty row with
tab-separated cell text. Empty paragraphs, empty shapes, and empty table rows are skipped.
`a:br` and multiple paragraphs preserve line breaks. Predefined entities and numeric
character references are decoded. Blocks keep the parser contract (`ordinal`, `blockType`,
`text`, `locator`) and also expose `kind` as a readable alias; `blockType` and `kind` are
`slide`, `text`, or `table`.

Locators use the slide part number and presentation order:

```js
// title or paragraph
{
  part: 'ppt/slides/slide5.xml',
  slide: 5,          // number from slide5.xml
  slideIndex: 2,     // 1-based presentation order
  shape: 2,          // 1-based shape in reading order
  paragraph: 1,      // 1-based paragraph in that shape
}

// simple table row
{
  part: 'ppt/slides/slide5.xml',
  slide: 5,
  slideIndex: 2,
  table: 1,          // 1-based table on the slide
  row: 2,            // 1-based row within the table
  cells: [1, 2],     // 1-based cell positions in that row
}
```

The parser result includes diagnostics `format: 'pptx'`, presentation/relationship part
names, `slideCount`, `blockCount`, `slideBlockCount`, `textBlockCount`, `tableCount`,
`tableRowCount`, `textFound`, `externalLinksIgnored`, `needsReview`, and `adapter`.
`externalLinksIgnored` is a count only; it never contains the URL, and `needsReview` is
true exactly when that count is greater than zero.

P0 is not a layout engine. Shape order is document order, not guaranteed visual reading order;
multi-column layouts, z-order, overlapping shapes, and grouped/rotated text may not read
naturally. Charts, SmartArt, pictures, media, speaker notes, animations, transitions, comments,
and embedded objects are not parsed. Only simple tables are supported; merged cells, spans,
and nested tables are not reconstructed. PPTM/POTM and encrypted presentations are not
supported.

## Qwen adapter

The Qwen adapter is opt-in and refuses public endpoints. It sends normalized text only,
has no tool access, and requires exact evidence substrings. It is not a parser, OCR engine,
permission checker, or source of truth.

## Tests

```powershell
npm --prefix plugins/umem-files test
```

The suite covers text ingestion, idempotency, active-content rejection, custom parser
registration, block locator/diagnostic persistence, malformed parser output, Chinese
bigram search, the PDF `UNSUPPORTED_PARSER` state, the text-PDF adapter boundary, the
injected PDF.js adapter (default and explicit page-mode compatibility, safe
document-option whitelisting, rejection of remote URLs, ASCII word joining without forced
CJK spacing, multi-page text, `hasEOL`, page locators, paragraph-mode blank-line and
line-boundary segmentation, Chinese/English boundaries, stable paragraph locators, empty
pages producing no blocks, diagnostics without source text, cleanup and destroy, async
page- and paragraph-mode parse commits/search, and safe job failure), the
OCR injection boundary (direct image OCR, injected rasterize plus per-page OCR, page
locators and normalized text, missing OCR/rasterizer, engine/rasterizer throws, invalid
non-JSON output, duplicate/descending/out-of-range page numbers, page/text/input limits,
page-level confidence/language, and proof that failed OCR jobs commit no blocks/FTS rows
and leak no source text or base64), the
synthetic `file_job` lifecycle (idempotent enqueue, queue order, expired-lease retry,
success/failure/blocked transitions, and unknown document/job handling), the manual
runner (success, empty queue, missing-handler `HANDLER_NOT_FOUND`, retryable requeue,
permanent/blocked failures, handler return values, read-only context, sanitized error
details, async handlers, and invalid handler registration), the receive -> parse
path (receive-only state, receive idempotency, size/macro/archive checks, parse commit
and search, unknown-parser rejection/blocking, and raw-byte exclusion from job errors), and
the enrich stage (synthetic parse -> enrich write-back of summary/tags/facts/evidence,
invalid-evidence and throwing-enricher `ENRICH_FAILED` sanitization, uncommitted-document
blocking, no-pending idempotency, `maxChunks` batching, the enricher's store-free input, and
the `createFilePlugin` wrapper), and the enrichment summary (all-pending, partial
success/failure with id-only failed chunks, and unknown/no-chunk documents). DOCX/OOXML
tests use a fake JSZip-like module and synthetic XML only: paragraphs, Title/Heading
styles, simple table rows, entity and character-reference decoding, locators, async parse
-> commit -> FTS, OOXML MIME routing, unchanged ordinary-ZIP/macro rejection, missing
`word/document.xml`, malformed XML, safe job failure, and proof that the parse path does
not invoke an enricher or Qwen. XLSX tests also use a fake JSZip-like module and synthetic
XML only: shared strings with rich-text runs and ignored phonetic hints, multiple sheets,
inline/numeric/boolean/formula/error/unknown/empty cells, sparse and sequential row/cell
locators, DOCTYPE/script/external-relationship/path-traversal rejection, missing workbook/
relationships/sheet parts, oversized parts, malformed XML, shared-string failures, async
parse -> commit -> FTS, macro MIME rejection, no Qwen/enricher call, and proof that parse
failures do not persist source text. PPTX tests likewise use a fake JSZip-like module and
synthetic XML only: non-contiguous slide parts ordered through `presentation.xml` and its
relationships, title/text/table blocks, multiple text boxes, grouped shapes, line breaks,
entities, ignored layout/master/notes/media slide relationships, external hyperlinks
ignored with `externalLinksIgnored`/`needsReview` while blocks and FTS still commit,
dangerous external image/OLE/package/unknown relationships rejected, DOCTYPE/processing-
instruction/dangerous-element rejection, external relationship URL non-disclosure in
errors, diagnostics, and artifact JSON, path traversal, missing
presentation/relationships/slides, duplicate/descending/out-of-range slide numbers,
oversized parts, malformed XML, async parse -> commit -> FTS, `.pptm`/`.potm` active-content
rejection, no Qwen/enricher call, and proof that parse failures do not persist source text.
Knowledge-projection tests use the same synthetic text and in-process fake enricher only:
they cover summary/tag/claim projection with evidence digests and inherited locators,
optional entity/relation projection with normalized keys and filters, bounded Qwen
validation, idempotent replacement, failed/invalid/no-projection paths, profile/model
provenance, Chinese/English tag normalization, document/owner isolation, and FK cascade
deletion. Lifecycle tests use synthetic text and in-process enrichment only: they cover a
shared original object surviving the first purge and disappearing with the last reference,
derived artifact/block/chunk/FTS/knowledge/job deletion, redacted purge audit rows, expired/
future/NULL/`deleted` retention selection, batch limits, repeated-purge and unknown-document
`DOCUMENT_NOT_FOUND`, `STORAGE_PATH_ESCAPE`/`STORAGE_PATH_CONFLICT` fail-closed behavior,
missing-file idempotency, and the `createFilePlugin` lifecycle wrappers.
Enrich tests use a fake in-process enricher only; they do not call a real Qwen endpoint or
read a user PDF. OCR tests use opaque Buffer placeholders and in-process fake OCR/rasterizer
functions only; they never create a real image or PDF, install an OCR engine, or call a
network service. Additional hardening tests cover PDF.js page/per-page-text/cumulative-text/
block limits with cleanup/destroy assertions, DOCX oversized decompressed parts without XML
content in errors, SQLite capability probes (both FTS5 options, old/new version messages, and
real-schema probe cleanup), and `requireOwnerScope` in both compatibility and enforced modes
including cross-owner search/knowledge isolation.

The `umem-host.test.js` smoke test starts the umem HTTP service on a random loopback port,
uses an independent FileStore database for receive/parse/search, closes and reopens that
file store, and verifies purge without modifying the umem core database.

The synonym tests use only synthetic Chinese and English text and cover ordinary-vs-expanded
FTS, NFC/case normalization, alias and abbreviation lookup, original-term priority, synonym
weights, duplicate terms/groups, expansion caps, owner-scope isolation in both modes,
reserved FTS/script/URL/control-character rejection, replacement/deletion, purge behavior,
redacted synonym audits, and the legacy `search(query)` compatibility path.

Use synthetic documents for tests. Do not place real sensitive files in fixtures, logs,
or model probes.

