// service.js
// 统一记忆库门面：把 Store（存储）与 acl.js（权限边界）组合起来。
//
// ★ 全部方法【同步】。SQLite 本身就是同步的，包成 Promise 只会让调用方更容易写错
//   （比如忘了 await 就拿到 undefined）。
// ★ `as`（以谁的身份查询）必须由调用方服务端注入；本层不做身份识别，
//   只做「给定身份 → 裁剪可见性」。这是整个分级访问的信任边界。

import { Store } from './store.js';
import { resolvePerson, canRead, filterReadable, redactMemory } from './acl.js';
import { defaultSensitivity, clampSensitivity, ROLES } from './constants.js';
import { selectForPrompt } from './select.js';
import { normalizeWorldBookV2Input } from './validate.js';
import { findUnsupportedWorldBookV2Fields } from './domain/worldbookCapability.js';
import {
  deleteBook,
  getBook,
  listBooks,
  upsertBook,
} from './services/worldbookService.js';
import {
  patchMemory as patchMemoryEntry,
  replaceMemory as replaceMemoryEntry,
} from './services/memoryService.js';
import {
  ACTIVATION_LOGICS,
  parseKeywordList,
  resolveEntries,
  buildFtsQuery,
} from './worldbook.js';
import {
  AFFINITY_DEFAULT,
  AFFINITY_MAX_DELTA,
  AFFINITY_DAILY_CAP,
  AFFINITY_SCOPE_GLOBAL,
  affinityScopeFor,
  resolveAffinityEnabled,
  decideAffinityChange,
  affinityBand,
  capForRole,
  clampAffinity,
} from './affinity.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** 空操作流水的去重窗口：同一 (会话,人) 每小时最多留一条 applied=0 的记录。 */
const NOOP_LOG_WINDOW_MS = 60 * 60 * 1000;

/** 会话 key 的合法形状。好感度按会话存档，来历不明的 key 一律拒收。 */
const ORIGIN_KEY_RE = /^(group|private):\d+$/;

function httpError(message, status, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

/** 只对真实 QQ 号自动建档；group:xxx / ai / system 不是「人」，不建。 */
const QQ_ID_RE = /^qq:\d+$/;

export class UnifiedMemory {
  constructor({ dbPath, now, affinity } = {}) {
    this.store = new Store({ dbPath, now });
    this.now = now ?? (() => Date.now());
    // 好感度的可调参数。默认值全部来自 affinity.js，这里只做覆盖。
    this.affinity = {
      maxDelta: Number.isFinite(Number(affinity?.maxDelta)) ? Number(affinity.maxDelta) : AFFINITY_MAX_DELTA,
      dailyCap: Number.isFinite(Number(affinity?.dailyCap)) ? Number(affinity.dailyCap) : AFFINITY_DAILY_CAP,
      initial: Number.isFinite(Number(affinity?.initial)) ? clampAffinity(affinity.initial) : AFFINITY_DEFAULT,
    };
  }

  init() {
    this.store.init();
    return this;
  }

  close() {
    this.store.close();
  }

  /**
   * 自动建档（方案 C）：见到没见过的 QQ 号，就按最保守的 stranger(0) 建一条。
   *
   * 为什么要自动建：否则「谁来过」这件事根本无从查起，你也没法给一个
   * 系统不认识的人授权。等级仍然只靠 A（CLI）或 B（管理员对话）提升 ——
   * 自动建档【只给 0 级】，绝不猜测关系。
   */
  ensurePerson(personId) {
    const id = personId === null || personId === undefined ? '' : String(personId);
    if (!QQ_ID_RE.test(id)) return null;

    const existing = this.store.getPerson(id);
    if (existing) return existing;

    const row = this.store.upsertPerson({ personId: id, role: 'stranger', accessLevel: 0 });
    this.store.audit({
      actor: 'system',
      action: 'person',
      target: id,
      detail: { auto: true, role: 'stranger', accessLevel: 0 },
    });
    return row;
  }

  /** 身份解析。库里查不到的人按 stranger(0) 处理 —— 绝不 fail-open。 */
  _person(as) {
    // 必须是非空字符串：否则传对象会拼出 '[object Object]' 这种 key，
    // 既不报错也查不到东西，只在审计里留下一堆看不懂的垃圾。
    if (typeof as !== 'string' || as.trim() === '') {
      throw httpError('as 必须是非空字符串（必须由服务端注入，不能让 AI 自己填）', 400);
    }
    this.ensurePerson(as);
    return resolvePerson(this.store.getPerson(as));
  }

  /**
   * 召回。返回可读条目 + 被隐藏的【数量】与【最高等级】，
   * 但不返回被隐藏的内容 —— 让 AI 能说「有些事我不能在这讲」，同时一个字都不漏。
   */
  recall({ as, query, kinds, subject, limit, weighted, perKind } = {}) {
    const person = this._person(as);

    const hasQuery = query !== undefined && query !== null && String(query).trim() !== '';
    const candidates = hasQuery
      ? this.store.searchMemories({ query, kinds, subject, limit })
      : this.store.listMemories({ kinds, subject, limit });

    const { items, hiddenCount, hiddenMaxLevel } = filterReadable(person, candidates);

    // 加权选择：不按"最新 N 条"而是按权重选，避免重要的老记忆沉底。
    // 注意顺序 —— 必须先做权限裁剪再加权，绝不能让权重决定"谁能看见什么"。
    const selected = weighted
      ? selectForPrompt(items, { perKind: perKind ?? limit ?? 60, now: this.now() })
      : items;

    const out = selected.map(redactMemory);

    // 记录"被用过"，否则复用度信号永远是 0
    if (out.length > 0) {
      try { this.store.touchUsed(out.map((m) => m.id), this.now()); } catch { /* 记为尽力而为 */ }
    }

    this.store.audit({
      actor: person.person_id || String(as),
      action: 'recall',
      target: hasQuery ? String(query).trim() : (subject ?? '*'),
      detail: {
        hits: out.length,
        hidden: hiddenCount,
        hiddenMaxLevel,
        kinds: kinds ?? null,
        subject: subject ?? null,
      },
    });

    return {
      items: out,
      hidden: hiddenCount,
      hiddenMaxLevel,
      as: person.person_id || String(as),
      accessLevel: person.access_level,
    };
  }

  /** 关于某人/某主题的全部可读记忆。 */
  about(subject, { as, limit } = {}) {
    return this.recall({ as, subject, limit });
  }

  /** 写入。没给 sensitivity 时按来源推断：私聊 1（隐私）、群聊 0（普通）。 */
  remember(input = {}, opts = {}) {
    const payload = { ...input };
    if (payload.sensitivity === undefined || payload.sensitivity === null) {
      payload.sensitivity = defaultSensitivity(payload.originKind);
    }

    // C：作者若是没见过的 QQ 号，顺手建档为 stranger(0)
    this.ensurePerson(payload.author);

    // ★ 写入与审计必须同生同灭：记忆落库了但审计没写，事后无法追责；
    //   审计写了但记忆没落库，审计就是假的。store.transaction 可重入，
    //   remember() 内部自己的事务会安全地加入外层，不会重复 BEGIN。
    const mem = this.store.transaction(() => {
      const written = this.store.remember(payload, opts);

      this.store.audit({
        actor: written?.author ?? 'system',
        action: 'write',
        target: written ? String(written.id) : null,
        detail: {
          kind: payload.kind,
          subject: payload.subject ?? 'self',
          sensitivity: payload.sensitivity,
        },
      });

      return written;
    });

    // ★ 返回形状必须与 recall() 一致（都是归一化后的驼峰形状）。
    //   否则调用方要按「从哪个接口拿的」写两套字段名，迟早出错。
    return mem ? redactMemory(mem) : mem;
  }

  /** 遗忘。调用方必须对这条记忆有读权限，否则不允许删。 */
  forget(id, { as } = {}) {
    const person = this._person(as);
    const mem = this.store.getMemory(id);
    if (!mem) throw httpError('记忆不存在', 404);
    if (!canRead(person, mem)) throw httpError('权限不足', 403);

    // ★ 删除与审计同生同灭：删了却没留痕，事后无法追责；
    //   留痕却没删掉，审计就是错的。
    this.store.transaction(() => {
      this.store.forget(id);
      this.store.audit({
        actor: person.person_id || String(as),
        action: 'forget',
        target: String(id),
        detail: { kind: mem.kind, sensitivity: mem.sensitivity },
      });
    });

    return { ok: true };
  }

  /**
   * 修改 metadata / lifecycle（正文不可变）。唯一入口见 services/memoryService.js。
   * @param {number} id
   * @param {object} patch sensitivity|evidence|evidenceRef|extra|expiresAt|status
   * @param {{as?:string, actor?:string}} [opts]
   */
  patchMemory(id, patch, { as, actor } = {}) {
    return patchMemoryEntry(this.store, { id, patch, as, actor });
  }

  /**
   * 用新正文替换旧记忆（新建 + 归档旧行，同一事务）。
   * @param {number} id
   * @param {object} input 新的记忆字段（text 必填）
   * @param {{as?:string, actor?:string}} [opts]
   */
  replaceMemory(id, input, { as, actor } = {}) {
    return replaceMemoryEntry(this.store, { id, input, as, actor });
  }

  upsertPerson(input = {}) {
    // 未知 role 会被 resolvePerson 归一成 stranger（权限不会放大），
    // 但脏字符串会留在库里和审计里，所以还是挡在门口。
    if (input.role !== undefined && input.role !== null && !ROLES.includes(input.role)) {
      throw httpError('role 必须是 ' + ROLES.join(' / '), 400);
    }
    // ★ 必须 clamp：store 层不夹紧，99 之类会直接撞 DB 的 CHECK 约束抛异常。
    //   （原来只校验了 role，漏了等级 —— 冒烟测试抓到的。）
    const input2 = { ...input };
    if (input2.accessLevel !== undefined && input2.accessLevel !== null) {
      const lv = Number(input2.accessLevel);
      if (!Number.isFinite(lv)) throw httpError('accessLevel 必须是数字 0~3', 400);
      input2.accessLevel = clampSensitivity(lv);
    }
    const person = this.store.upsertPerson(input2);
    this.store.audit({
      actor: 'system',
      action: 'person',
      target: input.personId ?? null,
      detail: { role: input.role ?? null, accessLevel: input.accessLevel ?? null },
    });
    return person;
  }

  grant(personId, accessLevel, note) {
    // 不校验的话 undefined / NaN 会直接写进库，读的时候又被 resolvePerson clamp，
    // 造成「库里存的」和「实际生效的」不一致，排查时极其误导。
    if (typeof personId !== 'string' || personId.trim() === '') {
      throw httpError('personId 必须是非空字符串', 400);
    }
    const level = Number(accessLevel);
    if (!Number.isFinite(level)) throw httpError('accessLevel 必须是数字 0~3', 400);
    const person = this.store.grant(personId, clampSensitivity(level), note);
    this.store.audit({
      actor: 'system',
      action: 'grant',
      target: personId ?? null,
      detail: { accessLevel },
    });
    return person;
  }

  getPerson(personId) {
    return this.store.getPerson(personId);
  }

  listPersons() {
    return this.store.listPersons();
  }

  stats() {
    return this.store.stats();
  }

  audit(limit) {
    return this.store.listAudit(limit);
  }

  purgeExpired() {
    return this.store.purgeExpired();
  }

  // ── 好感度（粒度：会话 × 人）────────────────────────────────────
  //
  // ★★ 与 `as` 同级的两条信任规则 ★★
  //   1. `originKey`（这是哪个会话）由桥接服务端从真实消息判定，不由 AI 传。
  //   2. `personId`（对谁）也必须由桥接从会话真实成员解析后传入；
  //      本层【再次】从库里读 role 来决定上限 —— 即使调用方撒谎，
  //      也只能影响"给谁记账"，影响不了"这个人能到多高"。

  /** 会话 key 必须是合法形状，否则拒收。 */
  _origin(originKey) {
    const key = typeof originKey === 'string' ? originKey.trim() : '';
    if (!ORIGIN_KEY_RE.test(key)) {
      throw httpError('originKey 必须是 private:<QQ> 或 group:<群号>', 400);
    }
    return key;
  }

  /**
   * 被评价者的角色 —— **好感度上限的唯一来源**。
   * 只从 person 表读；没见过的 QQ 号按 stranger 自动建档（只给 0 级，不猜关系）。
   */
  _subjectRole(personId) {
    const id = typeof personId === 'string' ? personId.trim() : '';
    if (!id) throw httpError('personId 必须是非空字符串', 400);
    this.ensurePerson(id);
    const row = this.store.getPerson(id);
    return row?.role ?? 'stranger';
  }

  /** 把一行 affinity 包成对外的视图（补上现算的 band / cap / 额度）。 */
  _affinityView(row, role) {
    const value = clampAffinity(row?.value ?? this.affinity.initial);
    const cap = capForRole(role);
    const spent24h = this.store.affinitySpent24h(
      row.origin_key,
      row.person_id,
      this.now() - DAY_MS
    );
    return {
      originKey: row.origin_key,
      personId: row.person_id,
      value,
      band: affinityBand(value),
      role,
      cap,
      atCap: value >= cap,
      spent24h,
      remaining24h: Math.max(0, this.affinity.dailyCap - spent24h),
      updatedAt: row.updated_at,
    };
  }

  /** 查某个 (会话, 人) 的好感度。不存在则按初始值建档（不写流水）。 */
  affinityOf({ originKey, personId } = {}) {
    const key = this._origin(originKey);
    const role = this._subjectRole(personId);
    const row = this.store.ensureAffinity(key, personId, this.affinity.initial);
    return this._affinityView(row, role);
  }

  /**
   * 变更好感度。**所有写路径的唯一入口**（AI 提案、管理员手动设定都走这里）。
   *
   * @param {object} p
   * @param {number} [p.delta]    AI 提案的增减
   * @param {number} [p.absolute] 管理员指定的绝对值（给了就忽略 delta）
   * @param {string} [p.source]   ai | owner | system
   * @param {string} [p.actor]    审计用：谁发起的
   * @param {string} [p.reason]   AI 给的理由，人类可读
   */
  affinityAdjust({
    originKey,
    personId,
    delta,
    absolute,
    reason,
    actor,
    source = 'ai',
  } = {}) {
    const key = this._origin(originKey);
    const role = this._subjectRole(personId);
    // ★ 非法 source 必须报错，不能静默降级成 'ai'：
    //   source 决定这条流水算不算 AI 的 24h 额度，也是审计里「谁改的」的唯一依据。
    //   静默改写等于把调用方的错误悄悄洗成一条看似合法的记录。
    const src = source ?? 'ai';
    if (!['ai', 'owner', 'system'].includes(src)) {
      throw httpError('source 必须是 ai / owner / system', 400);
    }

    // ★ 开关是「运行期总闸」，必须拦住【写入】而不只是拦住显示。
    //   否则管理员关掉之后，值照样在背后被改 —— 开关就成了骗人的摆设。
    //   管理员想恢复写入，得先把这个会话（或全局）打开。
    if (!this.affinityEnabled(key)) {
      throw httpError('该会话的好感度功能已关闭（管理员可发送「好感度开」恢复）', 403);
    }

    const row = this.store.ensureAffinity(key, personId, this.affinity.initial);
    const before = clampAffinity(row.value);

    // 额度只认「已经落地的变化」，所以要把本行自己的历史拿出来算。
    const spent24h = this.store.affinitySpent24h(key, personId, this.now() - DAY_MS);

    const decision = decideAffinityChange({
      current: before,
      role,
      delta,
      absolute,
      maxDelta: this.affinity.maxDelta,
      dailyCap: this.affinity.dailyCap,
      spent24h,
      source: src,
    });

    // ── 空操作短路 ──────────────────────────────────────────────────
    // 什么都没变（已在上限 / 额度耗尽 / 提案 0）时，不再写流水与审计。
    // 旧引擎没有这道闸，模型把「越高越好」饱和后每回合重复写一次 100/100，
    // 实测刷出 131 条无意义记录，全部永久留在存档和上下文里。
    //
    // 但也不能一刀切不留痕：同一个 (会话,人) 每小时最多留一条空操作记录，
    // 这样「AI 在硬顶上限」这件事仍然查得到，又不会淹掉日志。
    const isNoop = decision.applied === 0;
    let deduped = false;
    if (isNoop) {
      const last = this.store.lastAffinityLog(key, personId);
      if (last && Number(last.applied) === 0 && this.now() - Number(last.at) < NOOP_LOG_WINDOW_MS) {
        deduped = true;
      }
    }

    const saved = deduped
      ? row
      : this.store.saveAffinity({
          originKey: key,
          personId,
          value: decision.next,
          log: {
            beforeV: before,
            afterV: decision.next,
            proposed: decision.proposed,
            applied: decision.applied,
            cap: decision.cap,
            cappedBy: decision.cappedBy,
            reason: reason ?? null,
            actor: actor ?? src,
            source: src,
          },
        });

    if (!deduped) {
      this.store.audit({
        actor: actor ?? src,
        action: 'affinity',
        target: `${key}|${personId}`,
        detail: {
          before,
          after: decision.next,
          proposed: decision.proposed,
          applied: decision.applied,
          cappedBy: decision.cappedBy,
          cap: decision.cap,
          source: src,
        },
      });
    }

    return {
      ...this._affinityView(saved, role),
      before,
      applied: decision.applied,
      proposed: decision.proposed,
      cappedBy: decision.cappedBy,
      cap: decision.cap,
      // 明确告诉 AI「这次没生效、别再试」——旧引擎缺的就是这句话。
      noop: isNoop,
      deduped,
    };
  }

  /** 某会话下的全部好感度（按值降序）。 */
  affinityList(originKey) {
    const key = this._origin(originKey);
    // ★ 必须 `?? 'stranger'`：store 里是 LEFT JOIN person，
    //   personId 不是 qq:<数字>（比如 'ai'）时 role 是 null，
    //   而 capForRole(null) 恰好也是 80 —— 结果对，但字段值会和
    //   GET /api/affinity 返回的 'stranger' 不一致，调用方按两个接口拼数据时会困惑。
    return this.store.listAffinity(key).map((row) => this._affinityView(row, row.role ?? 'stranger'));
  }

  /** 同一个人在【所有会话】里的好感度 —— 用于回答"他整体上对我怎样"。 */
  affinityByPerson(personId) {
    const role = this._subjectRole(personId);
    return this.store.listAffinityByPerson(personId).map((row) => this._affinityView(row, role));
  }

  affinityHistory({ originKey, personId, limit } = {}) {
    const key = originKey === undefined ? undefined : this._origin(originKey);
    return this.store.affinityHistory({ originKey: key, personId, limit });
  }

  // ── 开关（全局主开关 + 每会话独立覆盖）──────────────────────────

  /**
   * 该会话现在是否启用好感度。
   * 优先级：会话覆盖 > 全局 > 默认开（真正的总闸在 config.json）。
   */
  affinityEnabled(originKey) {
    const key = this._origin(originKey);
    const g = this.store.getSwitch(AFFINITY_SCOPE_GLOBAL);
    const o = this.store.getSwitch(affinityScopeFor(key));
    return resolveAffinityEnabled(key, {
      global: g ? !!g.enabled : null,
      perOrigin: o ? !!o.enabled : null,
    });
  }

  /**
   * 设置开关。
   * @param {string} scope 'global' 或 'origin:<会话key>'
   */
  affinitySetSwitch({ scope, enabled, note, actor } = {}) {
    const raw = typeof scope === 'string' ? scope.trim() : '';
    const valid =
      raw === AFFINITY_SCOPE_GLOBAL ||
      (raw.startsWith('origin:') && ORIGIN_KEY_RE.test(raw.slice('origin:'.length)));
    if (!valid) {
      throw httpError("scope 必须是 'global' 或 'origin:<private|group>:<id>'", 400);
    }
    if (typeof enabled !== 'boolean') throw httpError('enabled 必须是布尔值', 400);

    const row = this.store.setSwitch(raw, enabled, note);
    this.store.audit({
      actor: actor ?? 'system',
      action: 'affinity-switch',
      target: raw,
      detail: { enabled, note: note ?? null },
    });
    return { scope: row.scope, enabled: !!row.enabled, note: row.note, updatedAt: row.updated_at };
  }

  affinitySwitches() {
    return this.store.listSwitches().map((row) => ({
      scope: row.scope,
      enabled: !!row.enabled,
      note: row.note,
      updatedAt: row.updated_at,
    }));
  }

  affinityStats() {
    return this.store.affinityStats();
  }

  // ── 世界书（World Book）──────────────────────────────────────────
  //
  // ★ 与记忆/好感度同一条信任规则：`originKey`（这是哪个会话）由桥接服务端
  //   从真实消息判定后传入，不接受 AI 传参。世界书本身没有"某人能不能看"的
  //   权限分级（设计稿 §9 把它列成待补项），所以 v1 不做内容过滤 ——
  //   但条目内容的来源（谁来写）在桥接侧仍然只有管理员/控制台。
  //
  // ★ 本层负责"取候选 + 存记账"，匹配/预算/渲染全在 worldbook.js（纯函数）。

  /** 列出条目（控制台/调试用）。 */
  worldBookList({ bookId, q, limit, includeDisabled } = {}) {
    return this.store.listWorldBookEntries({ bookId, q, limit, includeDisabled });
  }

  // ── 世界书「书」（book）CRUD ─────────────────────────────────────
  // book 是可选的运维分组；entry.bookId 为 null 时不受书级预算限制。
  worldBookBookList(options = {}) {
    return listBooks(this.store, options);
  }

  worldBookBookGet(id) {
    return getBook(this.store, id);
  }

  /** 新建或全量更新一本书（id/title 必填，其余字段缺省 = 不变）。 */
  worldBookBookUpsert(input = {}) {
    return upsertBook(this.store, input);
  }

  worldBookBookDelete(id) {
    return deleteBook(this.store, id);
  }

  /**
   * 新建/更新条目。输入校验必须在这里做 ——
   * 否则脏数据落库后，每轮唤醒都要为它跑一遍匹配逻辑，而且查不出是谁写坏的。
   */
  worldBookUpsert(input = {}) {
    const id = String(input.id ?? '').trim();
    if (!id) throw httpError('缺少 id', 400);

    const payload = { ...input, id };

    // ★ v2 字段目前只建了列、没有运行时语义：写入时必须明确拒绝，
    //   而不是「保存成功但永不生效」。
    //   ★ 例外：值与库里已存的完全相同（编辑其它字段时原样回传）时放行，
    //     否则历史配置过 v2 的条目将永远无法再编辑。
    const existing = this.store.getWorldBookEntry(id);
    this._assertWorldBookV2Unsupported(payload, existing);

    if (payload.title !== undefined && typeof payload.title !== 'string') {
      throw httpError('title 必须是字符串', 400);
    }
    if (payload.content !== undefined && typeof payload.content !== 'string') {
      throw httpError('content 必须是字符串', 400);
    }
    if (payload.activationLogic !== undefined && !ACTIVATION_LOGICS.includes(payload.activationLogic)) {
      throw httpError(`activation_logic 必须是 ${ACTIVATION_LOGICS.join(' / ')}`, 400);
    }

    // 关键词既接受 JSON 数组，也接受 JSON 字符串（HTTP 传的是前者）。
    for (const field of ['primaryKeywords', 'secondaryKeywords', 'tags']) {
      if (payload[field] === undefined) continue;
      const v = payload[field];
      if (Array.isArray(v)) {
        payload[field] = JSON.stringify(v.map((x) => String(x ?? '')).filter((s) => s.trim()));
      } else if (typeof v === 'string') {
        // JSON 字符串原样存（parseKeywordList 读的时候两种都能吃）；
        // 非 JSON 的纯文本（手工写"阿露, Aru"）也切成 JSON 数组再存，保持列格式唯一。
        payload[field] = v.trim().startsWith('[')
          ? v
          : JSON.stringify(parseKeywordList(v));
      } else {
        throw httpError(`${field} 必须是数组或字符串`, 400);
      }
    }

    const existingEntry = existing;
    // title / content 是 NOT NULL：新建时必须给全，更新时可以只给一部分。
    if (!existingEntry) {
      if (!payload.title) throw httpError('新建条目必须给 title', 400);
      if (payload.content === undefined) throw httpError('新建条目必须给 content', 400);
    }

    const entry = this.store.upsertWorldBookEntry(payload);
    this.store.audit({
      actor: input.actor ?? 'system',
      action: existingEntry ? 'worldbook-update' : 'worldbook-create',
      target: id,
      detail: { title: entry?.title ?? null, enabled: entry?.enabled ?? null },
    });
    return entry;
  }

  /**
   * 拒绝当前版本不支持的 v2 字段（递归 / 互斥组 / 冷却 / 群与说话人作用域）。
   *
   * 为什么必须拒绝而不是忽略：这些字段在 schema 里存在、接口也能返回，
   * 但 worldbook.js 的 v1 匹配器根本不读它们。静默保存 = 配置看起来生效了，
   * 实际行为与配置无关，排查成本极高。
   *
   * 这个检查放在 service 层（而不是只放 HTTP 层），是为了同时覆盖
   * HTTP、CLI 与内部调用三条路径。
   */
  _assertWorldBookV2Unsupported(payload, existing = null) {
    // ★ 先规范化 + 类型校验：`1` / `'true'` / 错误的 scope 形状都必须在这里被拒，
    //   不能依赖 `=== true` 的严格比较 —— 内部调用会绕过它。
    const v2 = normalizeWorldBookV2Input(payload);
    // ★ 字段清单、默认值、结构化比较全部来自 domain/worldbookCapability.js。
    const problems = findUnsupportedWorldBookV2Fields(v2, existing);

    if (problems.length > 0) {
      throw httpError(
        `当前版本不支持世界书 v2 字段：${problems.join(', ')}（v1 仅实现关键词/常驻/预算/会话作用域）`,
        400,
        'WORLDBOOK_V2_UNSUPPORTED'
      );
    }
  }

  /** 软删（enabled=0）。默认就软删，绝不真删 —— 记账与历史要留着。 */
  worldBookDelete(id) {
    const key = String(id ?? '').trim();
    if (!key) throw httpError('缺少 id', 400);
    if (!this.store.getWorldBookEntry(key)) throw httpError('条目不存在', 404);
    const ok = this.store.setWorldBookEntryEnabled(key, false);
    this.store.audit({ actor: 'system', action: 'worldbook-delete', target: key, detail: { soft: true } });
    return { id: key, ok };
  }

  /**
   * 一次完整的解析（只算不写）：取候选 → 匹配 → 预算裁剪 → 渲染。
   *
   * @param {object} p
   * @param {string} p.scanText 扫描上下文
   * @param {string} p.originKey 会话 key（作用域与记账用）
   * @param {object} [p.options] {maxActivatedEntries,totalCharBudget,ftsPrefilterLimit}
   * @param {boolean} [p.record] true 时把命中写进 worldbook_injection（唤醒路径用）
   * @param {number} [p.turn]
   */
  worldBookResolve({ scanText, originKey, options = {}, record = false, turn = 0 } = {}) {
    const text = typeof scanText === 'string' ? scanText : String(scanText ?? '');
    const key = originKey ? String(originKey) : '';

    // 书级预算：只对有 bookId 的条目生效；禁用书下的条目不参与激活。
    const books = this.store.listWorldBookBooks({ includeDisabled: true, limit: 500 });
    const bookBudgets = new Map();
    const disabledBooks = new Set();
    for (const book of books) {
      if (!book.enabled) disabledBooks.add(book.id);
      if (book.maxEntries != null || book.charBudget != null) {
        bookBudgets.set(book.id, { maxEntries: book.maxEntries, charBudget: book.charBudget });
      }
    }

    const prefilterLimit = Number(options.ftsPrefilterLimit) || 120;
    const candidates = this.store.searchWorldBookCandidates(text, prefilterLimit);
    const constants = this.store.listConstantWorldBookEntries();

    // 合并候选（constant + FTS 命中），按 id 去重 ——
    // 同一个条目可能既是常驻又被关键词捞到，传两份进去虽然 resolveEntries 会去重，
    // 但 evaluateEntry 会白跑一遍，而且 dropped 里会出现重复项，诊断时容易误导。
    const seen = new Set();
    const entries = [];
    const disabledBookDropped = [];
    for (const e of [...constants, ...candidates]) {
      const id = String(e?.id ?? '');
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      if (e?.bookId && disabledBooks.has(String(e.bookId))) {
        disabledBookDropped.push({ entry: e, dropReason: 'book_disabled' });
        continue;
      }
      entries.push(e);
    }

    const result = resolveEntries({
      entries,
      scanText: text,
      originKey: key,
      options: { ...options, bookBudgets },
    });
    result.dropped.push(...disabledBookDropped);

    let recorded = 0;
    if (record && result.activated.length > 0) {
      recorded = this.store.recordWorldBookInjection({
        originKey: key,
        entryIds: result.activated.map((a) => a.entry.id),
        turn,
      });
    }

    this.store.audit({
      actor: 'system',
      action: 'worldbook-resolve',
      target: key || null,
      detail: {
        candidates: entries.length,
        activated: result.activated.length,
        chars: result.chars,
        recorded,
      },
    });

    return {
      originKey: key,
      text: result.text,
      chars: result.chars,
      usedChars: result.usedChars,
      // 记账要求的形状：只给 id 列表，调用方（桥接）不关心别的
      entryIds: result.activated.map((a) => a.entry.id),
      activated: result.activated.map((a) => ({
        id: a.entry.id,
        title: a.entry.title,
        score: a.score,
        via: a.via,
        matched: a.matched,
        priority: a.entry.priority,
      })),
      // 为什么没注入（v1 只给 dropReason，控制台诊断页放 v3）
      dropped: result.dropped.map((d) => ({
        id: d.entry?.id ?? null,
        title: d.entry?.title ?? null,
        reason: d.dropReason,
        error: d.error ?? null,
      })),
      stats: { candidates: entries.length, constants: constants.length },
    };
  }

  /** 单独记账（桥接侧已经算过一遍、只补记账时用）。 */
  worldBookInject({ originKey, entryIds, turn } = {}) {
    const key = String(originKey ?? '').trim();
    if (!key) throw httpError('缺少 originKey', 400);
    const ids = (Array.isArray(entryIds) ? entryIds : []).map(String).filter(Boolean);
    if (ids.length === 0) return { originKey: key, recorded: 0 };
    const recorded = this.store.recordWorldBookInjection({ originKey: key, entryIds: ids, turn });
    this.store.audit({
      actor: 'system',
      action: 'worldbook-inject',
      target: key,
      detail: { entryIds: ids, turn: Number(turn) || 0 },
    });
    return { originKey: key, recorded };
  }

  worldBookStats() {
    return this.store.worldBookStats();
  }

  worldBookInjections(originKey, limit) {
    return this.store.listWorldBookInjections(originKey, limit);
  }
}
