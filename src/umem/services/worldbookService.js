// umem/services/worldbookService —— 世界书「书」CRUD 的用例编排。
//
// L3 应用服务层：只调用 store 的 repo 方法 + 审计，不写 SQL；
// HTTP 层（server.js）只做参数校验与响应渲染。
import { validateWorldBookBookInput } from '../validate.js';

function httpError(message, status, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

export function listBooks(store, { includeDisabled = true, limit } = {}) {
  return store.listWorldBookBooks({ includeDisabled, limit });
}

export function getBook(store, id) {
  const key = String(id ?? '').trim();
  if (!key) throw httpError('缺少 id', 400, 'FIELD_REQUIRED');
  const book = store.getWorldBookBook(key);
  if (!book) throw httpError('书不存在', 404, 'WORLDBOOK_BOOK_NOT_FOUND');
  return book;
}

export function upsertBook(store, input = {}) {
  const payload = validateWorldBookBookInput(input);
  const existing = store.getWorldBookBook(payload.id);
  const book = store.upsertWorldBookBook(payload);
  store.audit({
    actor: input.actor ?? 'system',
    action: existing ? 'worldbook-book-update' : 'worldbook-book-create',
    target: payload.id,
    detail: {
      title: book?.title ?? null,
      enabled: book?.enabled ?? null,
      maxEntries: book?.maxEntries ?? null,
      charBudget: book?.charBudget ?? null,
    },
  });
  return book;
}

export function deleteBook(store, id) {
  const key = String(id ?? '').trim();
  if (!key) throw httpError('缺少 id', 400, 'FIELD_REQUIRED');
  const existing = store.getWorldBookBook(key);
  if (!existing) throw httpError('书不存在', 404, 'WORLDBOOK_BOOK_NOT_FOUND');
  const ok = store.deleteWorldBookBook(key);
  store.audit({
    actor: 'system',
    action: 'worldbook-book-delete',
    target: key,
    detail: { title: existing.title, detachedEntries: true },
  });
  return { id: key, ok };
}
