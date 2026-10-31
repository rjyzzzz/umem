const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_ERROR_CODE = 'HANDLER_FAILED';
const MACHINE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const MAX_DETAIL_DEPTH = 3;
const MAX_DETAIL_KEYS = 32;
const MAX_DETAIL_ARRAY_ITEMS = 20;
const MAX_DETAIL_STRING = 240;

const SAFE_DETAIL_KEYS = new Set([
  'documentid', 'documentids', 'chunkid', 'chunkids',
  'artifactid', 'artifactids', 'jobid', 'jobids',
  'sourceid', 'fileid', 'filename', 'filenames',
  'mimetype', 'contenttype', 'filesize', 'bytecount', 'bytecounts', 'bytescount',
  'errorcode', 'errorname', 'errortype',
]);
const UNSAFE_DETAIL_PREFIX = /^(text|content|body|raw|byte|buffer|payload|data|document|chunk|source|file|stack|message|error)/;

const READ_METHODS = [
  'getDocument',
  'getJob',
  'listJobs',
  'listChunks',
  'search',
  'listAudit',
];

export const HANDLER_NOT_FOUND = 'HANDLER_NOT_FOUND';
export const HANDLER_FAILED = DEFAULT_ERROR_CODE;

function assertPositiveInteger(value, name) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive integer`);
  }
}

function assertHandlerStage(stage) {
  if (typeof stage !== 'string' || stage.trim().length === 0) {
    throw new TypeError('handler stage must be a non-empty string');
  }
}

function normalizeNow(now) {
  if (typeof now === 'function') return now;
  if (Number.isInteger(now) && now >= 0) return () => now;
  throw new TypeError('now must be a function or a non-negative integer');
}

function assertStore(store) {
  if (!store || typeof store !== 'object') {
    throw new TypeError('store is required');
  }
  for (const method of ['claimNextJob', 'completeJob', 'failJob']) {
    if (typeof store[method] !== 'function') {
      throw new TypeError(`store.${method} must be a function`);
    }
  }
}

function normalizeHandler(stage, definition) {
  assertHandlerStage(stage);
  if (typeof definition === 'function') {
    return Object.freeze({
      handle: definition,
      retryable: false,
      blocked: false,
      errorCode: null,
    });
  }
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    throw new TypeError(`handler for stage "${stage}" must be a function or an object descriptor`);
  }
  const handle = definition.handle ?? definition.handler;
  if (typeof handle !== 'function') {
    throw new TypeError(`handler for stage "${stage}" must provide a function handle`);
  }
  const retryable = definition.retryable ?? false;
  const blocked = definition.blocked ?? false;
  if (typeof retryable !== 'boolean') {
    throw new TypeError(`handler for stage "${stage}" has a non-boolean retryable flag`);
  }
  if (typeof blocked !== 'boolean') {
    throw new TypeError(`handler for stage "${stage}" has a non-boolean blocked flag`);
  }
  const errorCode = definition.errorCode ?? null;
  if (errorCode !== null && (typeof errorCode !== 'string' || !MACHINE_CODE.test(errorCode))) {
    throw new TypeError(`handler for stage "${stage}" has an invalid errorCode`);
  }
  return Object.freeze({ handle, retryable, blocked, errorCode });
}

function buildRegistry(handlers) {
  const registry = new Map();
  if (handlers === undefined) return registry;
  if (handlers instanceof Map) {
    for (const [stage, definition] of handlers) {
      registry.set(stage, normalizeHandler(stage, definition));
    }
    return registry;
  }
  if (!handlers || typeof handlers !== 'object' || Array.isArray(handlers)) {
    throw new TypeError('handlers must be an object or Map');
  }
  for (const stage of Object.keys(handlers)) {
    registry.set(stage, normalizeHandler(stage, handlers[stage]));
  }
  return registry;
}

function isUnsafeDetailKey(key) {
  const compact = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (compact.length === 0) return true;
  if (SAFE_DETAIL_KEYS.has(compact)) return false;
  return UNSAFE_DETAIL_PREFIX.test(compact);
}

function sanitizeDetailString(value) {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .slice(0, MAX_DETAIL_STRING);
}

function sanitizeDetailValue(value, depth, seen) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string') return sanitizeDetailString(value);
  if (type === 'number') return Number.isFinite(value) ? value : null;
  if (type === 'boolean') return value;
  if (type !== 'object') return undefined;
  if (depth >= MAX_DETAIL_DEPTH || seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    const result = [];
    for (const item of value.slice(0, MAX_DETAIL_ARRAY_ITEMS)) {
      const sanitized = sanitizeDetailValue(item, depth + 1, seen);
      if (sanitized !== undefined) result.push(sanitized);
    }
    return result;
  }
  const result = {};
  for (const key of Object.keys(value).slice(0, MAX_DETAIL_KEYS)) {
    if (isUnsafeDetailKey(key)) continue;
    const sanitized = sanitizeDetailValue(value[key], depth + 1, seen);
    if (sanitized !== undefined) result[key] = sanitized;
  }
  return result;
}

function sanitizeErrorDetail(value) {
  try {
    const sanitized = sanitizeDetailValue(value, 0, new WeakSet());
    if (!sanitized || typeof sanitized !== 'object' || Array.isArray(sanitized)) return {};
    return sanitized;
  } catch {
    return {};
  }
}

function readExplicitBoolean(source, name) {
  if (!source || typeof source !== 'object') return undefined;
  const value = source[name];
  return typeof value === 'boolean' ? value : undefined;
}

function resolveFailureFlags(error, entry) {
  const blocked = readExplicitBoolean(error, 'blocked') ?? entry.blocked;
  const retryable = readExplicitBoolean(error, 'retryable') ?? entry.retryable;
  return { blocked, retryable: blocked ? false : retryable };
}

function validCode(value) {
  return typeof value === 'string' && MACHINE_CODE.test(value) ? value : null;
}

function resolveErrorCode(error, entry) {
  const fromError = error && typeof error === 'object'
    ? (validCode(error.errorCode) ?? validCode(error.code))
    : null;
  return fromError ?? entry.errorCode ?? DEFAULT_ERROR_CODE;
}

function errorDetail(error) {
  if (!error || typeof error !== 'object') return undefined;
  try {
    return error.detail ?? error.safeDetail;
  } catch {
    return undefined;
  }
}

function isThenable(value) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  return typeof value.then === 'function';
}

/**
 * Create a manually driven, single-step job runner.
 *
 * `runOnce()` claims at most one job. It never starts a loop, timer, thread, or
 * network request. Handlers receive `(job, context)`; the context is frozen and
 * exposes only read helpers, never the store or its database handle.
 */
export function createJobRunner(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('createJobRunner options must be an object');
  }
  const {
    store,
    handlers,
    now = Date.now,
    leaseMs = DEFAULT_LEASE_MS,
  } = options;

  assertStore(store);
  assertPositiveInteger(leaseMs, 'leaseMs');
  const clock = normalizeNow(now);
  const registry = buildRegistry(handlers);

  function readNow() {
    const value = clock();
    if (!Number.isInteger(value) || value < 0) {
      throw new TypeError('now() must return a non-negative integer');
    }
    return value;
  }

  function createReadView() {
    const reader = {};
    for (const method of READ_METHODS) {
      if (typeof store[method] === 'function') {
        reader[method] = (...args) => store[method](...args);
      }
    }
    return Object.freeze(reader);
  }

  function createContext(job, claimedAt) {
    return Object.freeze({
      jobId: job.id,
      documentId: job.document_id,
      stage: job.stage,
      attempts: job.attempts,
      now: claimedAt,
      leaseMs,
      read: createReadView(),
    });
  }

  function recordFailure(job, { errorCode, detail, retryable, blocked }) {
    return store.failJob(job.id, {
      errorCode,
      detail: sanitizeErrorDetail(detail),
      retryable,
      blocked,
    });
  }

  function recordHandlerFailure(job, entry, error) {
    let errorCode = entry.errorCode ?? DEFAULT_ERROR_CODE;
    let detail = {};
    let retryable = entry.retryable;
    let blocked = entry.blocked;
    try {
      const flags = resolveFailureFlags(error, entry);
      errorCode = resolveErrorCode(error, entry);
      detail = errorDetail(error);
      retryable = flags.retryable;
      blocked = flags.blocked;
    } catch {
      // Hostile error objects (throwing getters/proxies) fall back to the
      // handler descriptor defaults and an empty safe detail object.
    }
    return recordFailure(job, {
      errorCode,
      detail,
      retryable,
      blocked,
    });
  }

  function completeSuccess(job, result) {
    store.completeJob(job.id);
    return result;
  }

  function runOnce() {
    const claimedAt = readNow();
    const job = store.claimNextJob({ now: claimedAt, leaseMs });
    if (!job) return null;

    const entry = registry.get(job.stage);
    if (!entry) {
      return recordFailure(job, {
        errorCode: HANDLER_NOT_FOUND,
        detail: { stage: job.stage },
        retryable: false,
        blocked: true,
      });
    }

    const context = createContext(job, claimedAt);
    let returned;
    try {
      returned = entry.handle(job, context);
    } catch (error) {
      return recordHandlerFailure(job, entry, error);
    }

    let asynchronous;
    try {
      asynchronous = isThenable(returned);
    } catch (error) {
      return recordHandlerFailure(job, entry, error);
    }
    if (asynchronous) {
      return Promise.resolve(returned).then(
        (result) => completeSuccess(job, result),
        (error) => recordHandlerFailure(job, entry, error),
      );
    }
    return completeSuccess(job, returned);
  }

  function registerHandler(stage, definition) {
    const entry = normalizeHandler(stage, definition);
    registry.set(stage, entry);
    return runner;
  }

  function getHandler(stage) {
    return registry.get(stage)?.handle ?? null;
  }

  function hasHandler(stage) {
    return typeof stage === 'string' && registry.has(stage);
  }

  function listStages() {
    return [...registry.keys()];
  }

  const runner = Object.freeze({
    runOnce,
    registerHandler,
    getHandler,
    hasHandler,
    listStages,
  });
  return runner;
}
