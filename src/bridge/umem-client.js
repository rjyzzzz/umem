// umem-client.js
// 桥接 ↔ 统一记忆库（umem）适配层。
//
// ★★ 信任边界就在这里 ★★
//   `as`（以谁的身份读写记忆）必须由【桥接服务端】从真实消息里判定，
//   绝不能来自 AI 传的参数、也不能来自消息正文。
//   否则 AI 只要拿主人的 QQ 号问一句，就能把 3 级记忆全调出来 —— 分级就成了摆设。
//
//   本文件只做两件事：
//     1. 纯函数：从会话 key + recentMessages 判定说话人（可单测）
//     2. HTTP 客户端：带着服务端 token 去调 umem
//
// 认证用的是 umem 的服务 token（state/umem-token），只有桥接/CLI 持有。
// AI 永远不直接跟 umem 说话。

import { readFileSync } from 'node:fs';

const KEY_RE = /^(group|private):(\d+)$/;
const DIGITS_RE = /^\d+$/;

/**
 * 判定「现在是谁在说话」。
 *
 * - 私聊：对方就是说话人
 * - 群聊：取最后一条【入站】消息的 userId
 *   （bot 自己发的消息 isSelf=true，必须跳过，否则会把 bot 当成人）
 *
 * 判定不出来返回 null。调用方必须按 null 处理 —— 不许兜底成主人。
 *
 * @param {string} key 会话 key，形如 private:2673385107 / group:580750290
 * @param {Array} recentMessages 该会话的 st.recentMessages
 * @returns {string|null} 'qq:<QQ号>' 或 null
 */
export function speakerPersonId(key, recentMessages) {
  const m = KEY_RE.exec(String(key ?? ''));
  if (!m) return null;
  const kind = m[1];
  const id = m[2];

  if (kind === 'private') return `qq:${id}`;

  const list = Array.isArray(recentMessages) ? recentMessages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const msg = list[i];
    if (!msg || msg.isSelf) continue;
    const uid = msg.userId ?? msg.user_id;
    if (uid !== null && uid !== undefined && DIGITS_RE.test(String(uid))) {
      return `qq:${uid}`;
    }
  }
  return null;
}

/** 会话形态：private | group | null。 */
export function originKindOf(key) {
  const m = KEY_RE.exec(String(key ?? ''));
  return m ? m[1] : null;
}

/** QQ 号/群号的形状。真实号码都是 5~12 位，用它把脏字符串挡在外面。 */
const QQ_RE = /^\d{5,12}$/;

/**
 * 解析 AI 说的「对谁」，从会话形态 + 最近消息里判定 personId。
 *
 * ★★ 这是好感度的信任边界，与 speakerPersonId / `as` 同级 ★★
 *   纯函数，可单测（和 speakerPersonId 同理 —— 判身份的逻辑必须能脱离
 *   bridge.js 的庞大意境单独验证）。
 *
 *   - 私聊：**【无视 target】**，强制为会话对方本身。
 *     AI 只能对自己正在聊天的那个人有好感，不可能对第三方。
 *   - 群聊：target 必须能对上「最近消息里真实出现过的人」。
 *     对不上返回 null —— 不允许凭空给一个没出现过的人建好感度档案。
 *     isSelf 的消息一律跳过，否则 AI 能拿机器人自己的号当目标。
 *
 * 【身份以 QQ 号为准，昵称只是显示名】
 *   群友随时能改昵称，所以：
 *   1. QQ 号是唯一可靠的身份。名字匹配默认【关闭】（allowName=false）。
 *   2. 即使打开名字匹配，**同名对应多个 QQ 号时一律拒绝**（返回 null），
 *      绝不"取最近出现的那一个" —— 那正是"改成别人的昵称冒领好感度"的入口。
 *   存储层本来就是按 qq:<QQ号> 存的，所以改名不会丢数据、也不会串人。
 *
 *   注意：这里只决定「给谁记账」。对方**是不是管理员**由 umem 侧按 person.role
 *   决定上限，所以即使这里传进一个冒充者，也影响不了"他能到多高"。
 *
 * @param {string} key 会话 key，形如 private:2673385107 / group:580750290
 * @param {string} target AI 给的目标（QQ 号或昵称）；私聊下被忽略
 * @param {Array} recentMessages 该会话的 st.recentMessages
 * @param {{allowName?: boolean}} [opts] allowName=true 才允许按昵称匹配
 * @returns {{personId:string, name:string|null}|null}
 */
export function resolveAffinityTargetPerson(key, target, recentMessages, { allowName = false } = {}) {
  const m = KEY_RE.exec(String(key ?? ''));
  if (!m) return null;
  const kind = m[1];
  const selfId = m[2];

  // 私聊：target 无论写什么都被忽略
  if (kind === 'private') return { personId: `qq:${selfId}`, name: null };

  const wanted = String(target ?? '').trim();
  if (!wanted) return null;

  // 把最近消息里【真人】的 (QQ号, 昵称) 收集起来，bot 自己的消息必须跳过
  const entries = [];
  const list = Array.isArray(recentMessages) ? recentMessages : [];
  for (const msg of list) {
    if (!msg || msg.isSelf) continue;
    const uid = String(msg.userId ?? msg.user_id ?? '');
    if (!QQ_RE.test(uid)) continue;
    entries.push({ uid, name: String(msg.sender ?? msg.card ?? '').trim() });
  }

  // 1) 按 QQ 号精确匹配（推荐路径，身份唯一）
  if (/^\d+$/.test(wanted)) {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].uid === wanted) {
        return { personId: `qq:${entries[i].uid}`, name: entries[i].name || null };
      }
    }
    return null;
  }

  // 2) 按昵称匹配：仅在显式允许时，且必须【唯一】
  if (!allowName) return null;
  const hits = new Map(); // uid -> name
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].name && entries[i].name === wanted) hits.set(entries[i].uid, entries[i].name);
  }
  if (hits.size !== 1) return null; // 0 个 = 对不上；≥2 个 = 重名，拒绝猜
  const [uid, name] = [...hits.entries()][0];
  return { personId: `qq:${uid}`, name };
}

/** 桥接记忆类别 → umem 的 kind。 */
export function categoryToKind(category) {
  if (category === 'activeTopic') return 'topic';
  if (category === 'pendingThought') return 'thought';
  if (category === 'memberImpression') return 'impression';
  return null;
}

/**
 * 把 umem 条目投影回桥接原有的 formatMemoryV2 形状，
 * 这样提示词渲染、控制台、MCP 返回值全都不用改。
 */
export function toLegacyMemoryShape(items) {
  const activeTopics = [];
  const pendingThoughts = [];
  const memberImpressions = {};

  // ★ umem 的 listMemories 是 `ORDER BY updated_at DESC`（新在前）。
  //   而桥接上游沿用「时间正序 + 取尾部=最新」的约定（slice(-N)）。
  //   这里必须先转回正序，否则 slice(-N) 取到的是【最旧的 N 条】——
  //   表现为「新写入的记忆进不了窗口、条目一会儿有一会儿没」。
  const list = (Array.isArray(items) ? items : [])
    .slice()
    .sort((a, b) => {
      const ta = Number(a?.updatedAt ?? a?.createdAt ?? 0);
      const tb = Number(b?.updatedAt ?? b?.createdAt ?? 0);
      if (ta !== tb) return ta - tb;
      return Number(a?.id ?? 0) - Number(b?.id ?? 0);
    });

  for (const it of list) {
    if (!it) continue;

    if (it.kind === 'topic') {
      activeTopics.push({
        // ★ 带上库里的 id：注入时会把 #id 显示给模型，删的时候就能用它精确删除
        //   （以前只能按原文匹配，模型记错一个字就删不掉，条目就永远留着）。
        id: Number(it.id) || undefined,
        createdAt: it.createdAt,
        text: it.text,
        participants: Array.isArray(it.extra?.participants) ? it.extra.participants : [],
        pendingQuestion: it.extra?.pendingQuestion ?? '',
        lastMentionAt: it.extra?.lastMentionAt,
      });
    } else if (it.kind === 'thought') {
      pendingThoughts.push({
        id: Number(it.id) || undefined,
        createdAt: it.createdAt,
        text: it.text,
        motivation: it.extra?.motivation ?? '',
        expiresAt: it.expiresAt ?? undefined,
      });
    } else if (it.kind === 'impression') {
      const name = it.extra?.name || String(it.subject ?? '').replace(/^name:/, '');
      if (!name) continue;
      const traits = Array.isArray(it.extra?.traits) && it.extra.traits.length
        ? it.extra.traits
        : [it.text];
      const cur = memberImpressions[name];
      if (cur) cur.traits.push(...traits);
      else memberImpressions[name] = { traits };
    }
  }

  return { activeTopics, pendingThoughts, memberImpressions };
}

/**
 * 管理员指令解析（方案 B 的落地方式）。
 *
 * 为什么不走 AI：让模型去解析「把张三提到 2 级」再决定调哪个工具，
 * 等于把授权动作放进模型的自由度里。这里用固定指令，确定性、可审计、无法被诱导。
 *
 * @returns {{action:string, qq?:string, level?:number, note?:string}|null}
 */
export function parseOwnerCommand(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;

  // 授权 <QQ号> <等级>  /  grant <QQ> <level>
  // 中文习惯常常不打空格（「授权2473847929 3」），所以「授权」后的空白必须是可选的。
  // QQ 号本身够长（5~12 位）且等级限定 0-3，靠这两个约束来消歧，够稳。
  let m = /^(?:授权|grant)[\s\u3000]*(\d{5,12})[\s\u3000]+([0-3])(?:[\s\u3000]+(.*))?$/i.exec(raw);
  if (m) {
    return { action: 'grant', qq: m[1], level: Number(m[2]), note: (m[3] || '').trim() || undefined };
  }

  // 记忆用户 / people —— 列出现有档案
  if (/^(?:记忆用户|people|用户列表)$/i.test(raw)) return { action: 'people' };

  // 记忆统计 / memstats
  if (/^(?:记忆统计|memstats)$/i.test(raw)) return { action: 'stats' };

  // 好感度相关指令（在下面单独解析，逻辑稍长）
  const aff = parseAffinityCommand(raw);
  if (aff) return aff;

  return null;
}

/** 会话 key 的内部形状。管理员也可以用「群123 / 私聊456」这种中文写法。 */
const AFFINITY_KEY_RE = /^(group|private):(\d{1,12})$/;

/**
 * 把管理员写的目标解析成 umem 的 scope / originKey。
 * 接受：`group:123`、`private:456`、`群123`、`私聊456`、裸群号需带前缀所以不支持。
 * @returns {{scope:string, originKey?:string}|null}
 */
export function parseAffinityTarget(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;

  const m = AFFINITY_KEY_RE.exec(raw);
  if (m) return { scope: `origin:${raw}`, originKey: raw };

  const g = /^群[\s\u3000]*(\d{5,12})$/.exec(raw);
  if (g) return { scope: `origin:group:${g[1]}`, originKey: `group:${g[1]}` };

  const p = /^(?:私聊|好友)[\s\u3000]*(\d{5,12})$/.exec(raw);
  if (p) return { scope: `origin:private:${p[1]}`, originKey: `private:${p[1]}` };

  return null;
}

// 开关词表：**只在这里定义一次**，捕获正则与分类正则都由它构造。
//
// ★ 为什么要这样：原来捕获正则手写了「开|开启|打开|启用|on|关|关闭|禁用|停用|off」，
//   而分类用的 ON_WORDS/OFF_WORDS 里却还有 true|1|false|0 —— 那几个词永远捕获不到，
//   是够不到的死代码。更糟的是它会让读代码的人（和写文档的人）以为「好感度 true」能用。
//   现在两者同源，想加词只改一个数组，不可能再出现这种漂移。
export const AFFINITY_ON_WORDS = Object.freeze(['开', '开启', '打开', '启用', 'on', 'true', '1']);
export const AFFINITY_OFF_WORDS = Object.freeze(['关', '关闭', '禁用', '停用', 'off', 'false', '0']);
const AFFINITY_SWITCH_ALT = [...AFFINITY_ON_WORDS, ...AFFINITY_OFF_WORDS].join('|');

const ON_WORDS = new RegExp(`^(?:${AFFINITY_ON_WORDS.join('|')})$`, 'i');
const OFF_WORDS = new RegExp(`^(?:${AFFINITY_OFF_WORDS.join('|')})$`, 'i');

/**
 * 好感度管理员指令。
 *
 * 形态（都允许「好感度」/「affinity」两种写法）：
 *   好感度                        → 汇报开关状态与总览
 *   好感度开 / 好感度关            → 全局主开关
 *   好感度开 group:123            → 只对该会话打开（覆盖全局）
 *   好感度关 群123                 → 同上，中文写法
 *   好感度 2673385107             → 查看这个人在各会话里的好感度
 *   好感度设定 group:123 111111 90 → 手动设定（仍受角色上限：普通人最多 80）
 *
 * @returns {{action:string, ...}|null}
 */
export function parseAffinityCommand(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const PREFIX = '(?:好感度|affinity)';

  // 查询某人：`好感度 <QQ号>`
  let m = new RegExp(`^${PREFIX}[\\s\\u3000]+(\\d{5,12})$`, 'i').exec(raw);
  if (m) return { action: 'affinity-show', qq: m[1] };

  // 手动设定：`好感度设定 <会话> [QQ号] <值>`，也接受 `好感度 set ...`
  // （前缀与「设定/set」之间允许空格：外派测试发现原来要求紧贴，
  //   于是「好感度 set private:1 2 3」这种自然写法解析不出来）
  //
  // 支持的形态：
  //   · 私聊可省 QQ 号：`好感度设定 private:123456 80`
  //     会话 key 本身就决定了人；就算给了号也只认 key —— 与 AI 路径同一条规则。
  //   · 群聊必须给 QQ 号：`好感度设定 group:580750290 2673385107 80`
  //   · 完全省略会话 = 「当前这个私聊里的你」：`好感度设定 80`（由桥接补 key）
  //   · 值带正负号 = **相对调整**（`+5` / `-5`）；不带号 = 设为该值
  //
  // 为什么用"取最后一个 token 当值"而不是一条大正则：
  // 一条正则里放两个可选 token 会有回溯歧义（`好感度设定 private:1 80` 里
  // `80` 既可能被当成 QQ 号也可能被当成值），显式按 token 数分支更好推理、也更好测。
  const setMatch = new RegExp(`^${PREFIX}[\\s\\u3000]*(?:设定|设置|set)([\\s\\u3000]+[\\s\\S]*)?$`, 'i').exec(raw);
  if (setMatch) {
    const rest = String(setMatch[1] ?? '').trim();
    const parts = rest ? rest.split(/[\s\u3000]+/) : [];
    if (parts.length === 0) return { action: 'affinity-bad-value', raw: '' };

    const rawValue = parts[parts.length - 1];
    const relative = /^[+-]/.test(rawValue);
    const value = Number(rawValue);
    if (!Number.isFinite(value) || Math.abs(value) > 100) {
      return { action: 'affinity-bad-value', raw: rawValue };
    }

    const head = parts.slice(0, -1);
    if (head.length === 0) {
      // 只可能是「当前私聊里的你」：这条指令只在管理员私聊里生效，所以没有歧义
      return { action: 'affinity-set-here', value, relative };
    }

    const target = parseAffinityTarget(head[0]);
    if (!target) return { action: 'affinity-bad-target', raw: head[0] };
    // 参数过多：把【完整的】剩余参数报回去，而不是截一个残缺片段 ——
    // 报「1」这种片段管理员根本看不懂自己哪里写错了。
    if (head.length > 2) return { action: 'affinity-bad-target', raw: head.join(' ') };

    let qq = head[1] ?? null;
    if (target.originKey.startsWith('private:')) {
      // ★ 私聊：一律以会话 key 里的人为准，忽略（甚至纠正）手写的那一列
      qq = target.originKey.slice('private:'.length);
    } else if (!qq) {
      // 群聊：必须说清对谁，否则不知道该记到谁头上
      return { action: 'affinity-need-qq', originKey: target.originKey };
    }
    return { action: 'affinity-set', originKey: target.originKey, qq, value, relative };
  }

  // 开关：`好感度开 [目标]` / `好感度关 [目标]`；也接受「开启好感度」这种后置写法。
  // 词表与分类同源（AFFINITY_SWITCH_ALT），不会再出现"分类里认、捕获里不认"的死代码。
  m = new RegExp(`^${PREFIX}[\\s\\u3000]*(${AFFINITY_SWITCH_ALT})(?:[\\s\\u3000]+(\\S+))?$`, 'i').exec(raw);
  if (!m) {
    m = new RegExp(`^(${AFFINITY_SWITCH_ALT})${PREFIX}(?:[\\s\\u3000]+(\\S+))?$`, 'i').exec(raw);
  }
  if (m) {
    const enabled = ON_WORDS.test(m[1]) ? true : OFF_WORDS.test(m[1]) ? false : null;
    if (enabled === null) return null;
    const targetRaw = m[2];
    if (!targetRaw) return { action: 'affinity-switch', scope: 'global', enabled };
    const target = parseAffinityTarget(targetRaw);
    if (!target) return { action: 'affinity-bad-target', raw: targetRaw };
    return { action: 'affinity-switch', scope: target.scope, enabled };
  }

  // 状态：`好感度` / `好感度状态`
  if (new RegExp(`^${PREFIX}(?:[\\s\\u3000]*(?:状态|status|开关))?$`, 'i').test(raw)) {
    return { action: 'affinity-status' };
  }

  return null;
}

/**
 * 记忆敏感度：以来源默认值为【下限】，允许上调，绝不允许下调。
 *
 * 为什么只许上调：私聊里说的话默认是「隐私(1)」，如果允许模型把它降到
 * 「普通(0)」，那条私聊内容就会出现在群里 —— 这是单向的泄露风险。
 * 反过来，模型判断「这是机密」而调高，只会更保守，是安全的。
 *
 * @param {string} originKind private | group
 * @param {number|undefined} requested AI 请求的等级
 * @returns {number} 0..3
 */
export function resolveSensitivity(originKind, requested) {
  const base = originKind === 'private' ? 1 : 0;
  const n = Number(requested);
  if (!Number.isFinite(n)) return base;
  return Math.max(base, Math.min(3, Math.trunc(n)));
}

export class UmemClient {
  constructor({ baseUrl, tokenPath, timeoutMs = 6000 } = {}) {
    this.baseUrl = String(baseUrl ?? '').replace(/\/+$/, '');
    this.tokenPath = tokenPath ?? '';
    this.timeoutMs = timeoutMs;
    this._token = '';
  }

  get enabled() {
    return this.baseUrl.length > 0;
  }

  _readToken() {
    if (this._token) return this._token;
    try {
      this._token = readFileSync(this.tokenPath, 'utf8').trim();
    } catch {
      this._token = '';
    }
    return this._token;
  }

  async _req(pathname, { method = 'GET', body, query } = {}) {
    if (!this.enabled) throw new Error('umem 未配置 baseUrl');

    const url = new URL(this.baseUrl + pathname);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${this._readToken()}`,
          'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ac.signal,
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON 就当没有 */ }
      if (!res.ok) {
        const err = new Error(json?.error ?? `umem HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return json;
    } finally {
      clearTimeout(timer);
    }
  }

  health() { return this._req('/health'); }
  stats() { return this._req('/api/stats'); }

  recall({ as, query, kinds, subject, limit, weighted, perKind }) {
    return this._req('/api/recall', {
      query: {
        as,
        q: query,
        kinds: Array.isArray(kinds) ? kinds.join(',') : kinds,
        subject,
        limit,
        weighted: weighted ? '1' : undefined,
        perKind,
      },
    });
  }

  remember(input) {
    return this._req('/api/memory', { method: 'POST', body: input });
  }

  forget(id, as) {
    return this._req('/api/forget', { method: 'POST', body: { id, as } });
  }

  listPeople() { return this._req('/api/persons'); }

  grant(personId, accessLevel, note) {
    return this._req('/api/person/grant', {
      method: 'POST',
      body: { personId, accessLevel, note },
    });
  }

  upsertPerson(input) {
    return this._req('/api/person', { method: 'POST', body: input });
  }

  // ── 好感度 ──────────────────────────────────────────────────────
  // 说明：这里传的 originKey / personId 都必须由【桥接服务端】从真实消息判定后传入，
  // 和 `as` 一样属于信任边界，绝不能来自 AI 传参。

  affinityOf(originKey, personId) {
    return this._req('/api/affinity', { query: { originKey, personId } });
  }

  affinityList(originKey) {
    return this._req('/api/affinity/list', { query: { originKey } });
  }

  affinityByPerson(personId) {
    return this._req('/api/affinity/person', { query: { personId } });
  }

  affinityAdjust(input) {
    return this._req('/api/affinity/adjust', { method: 'POST', body: input });
  }

  affinityHistory({ originKey, personId, limit } = {}) {
    return this._req('/api/affinity/history', { query: { originKey, personId, limit } });
  }

  affinityEnabled(originKey) {
    return this._req('/api/affinity/enabled', { query: { originKey } });
  }

  affinitySwitches() {
    return this._req('/api/affinity/switches');
  }

  affinitySetSwitch({ scope, enabled, note, actor }) {
    return this._req('/api/affinity/switch', {
      method: 'POST',
      body: { scope, enabled, note, actor },
    });
  }

  // ── 世界书（World Book）──────────────────────────────────────────
  // 与记忆/好感度同一条信任规则：originKey 由桥接服务端判定后传入。
  // 匹配/预算/渲染全在 umem 侧（src/umem/worldbook.js），桥接只负责
  // 「拼扫描上下文 → 拿渲染好的块 → 插进提示词」。

  worldBookList({ bookId, q, limit, includeDisabled } = {}) {
    return this._req('/api/worldbook/list', { query: { bookId, q, limit, includeDisabled } });
  }

  worldBookUpsert(entry) {
    return this._req('/api/worldbook/entry', { method: 'POST', body: entry });
  }

  worldBookDelete(id) {
    return this._req('/api/worldbook/entry/delete', { method: 'POST', body: { id } });
  }

  /**
   * 解析一轮该注入哪些设定。
   * @param {{scanText:string, originKey:string, options?:object, record?:boolean, turn?:number}} p
   */
  worldBookResolve({ scanText, originKey, options, record, turn } = {}) {
    return this._req('/api/worldbook/resolve', {
      method: 'POST',
      body: { scanText, originKey, options, record, turn },
    });
  }

  worldBookInject({ originKey, entryIds, turn } = {}) {
    return this._req('/api/worldbook/inject', {
      method: 'POST',
      body: { originKey, entryIds, turn },
    });
  }
}
