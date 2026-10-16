/**
 * onebot11.js —— 自带的 OneBot 11 WebSocket 客户端（零依赖，用 Node 内置 WebSocket）。
 *
 * 为什么要有它：桥接目前唯一依赖 `@snowluma/sdk` 的地方就是它的 WebSocket 客户端
 * （`bridge.js` 的 `new SnowLumaWebSocketClient({...})`），而这层本质就是 OneBot 11：
 * 连上、发 `{action, params, echo}`、按 echo 收结果、把事件分发给 handler。
 * 把它自己实现掉，桥接就能在 **任何 OneBot 11 实现**上跑（SnowLuma / NapCat / LLOneBot / …），
 * 网关从"依赖"降级成"配置"。
 *
 * 它刻意保持了与 @snowluma/sdk 客户端**相同的方法名**，这样 bridge.js 只需要换一个 new：
 *   on('open'|'close'|'error') / onPrivateMessage / onGroupMessage / onNotice
 *   connect() / close()
 *   getLoginInfo / sendPrivateMessage / sendGroupMessage
 *   request(action, params) / raw(action, params)
 *   getGroupMemberInfo / getGroupMemberList / getMessage / getImage
 *
 * 鉴权：OneBot 11 的 WS 反连普遍用 `?access_token=` 查询参数（Node 内置 WebSocket 不支持自定义
 * 请求头，正好标准做法就是查询参数）。若对端只认 `Authorization: Bearer`，需要在驱动层换成
 * 自带握手实现的客户端 —— 见文件末尾 TODO。
 *
 * 尚未逐一对齐 NapCat 的动作名（标注「待校准」的地方），换网关前必须跑一遍兼容性冒烟测试。
 *
 * ── NapCat 兼容层（2026-10-07 加）────────────────────────────────────────────
 * 思路不是"按网关名写 if"，而是**失败即换名/换参数重试**，所以对 SnowLuma 零影响
 * （第一个变体就成功，不会走后面的）：
 *   · 动作名变体：`group_poke` → 若报 unknown 再试 `send_poke`；`send_poke` → 再试 `friend_poke`
 *   · `modify_custom_face`（SnowLuma 名）→ 不行就试 NapCat 的 `set_custom_face_desc`
 *     （注意它要 res_id + md5，兼容层会先拉一次收藏表情列表把这两个字段补齐）
 *   · `add_custom_face`：SnowLuma 收 `base64://…`，NapCat 要求**本地文件路径**（它要 stat）
 *     → 先原样试，失败就把 base64 落成临时文件再试，用完删
 *   · 返回值字段归一：NapCat 的收藏表情用 `emojiId`，桥接与本地表情库认 `emoji_id`
 * 失败重试只在"未知动作/未实现"这类错误上做；真错误（参数不对等）原样返回，不掩盖问题。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULTS = {
  reconnect: true,
  requestTimeoutMs: 20000,
  connectWaitMs: 15000,
  minBackoffMs: 1000,
  maxBackoffMs: 30000,
};

/** 「网关不认识这个动作」的判定：retcode 1404 或错误文本里出现 unknown/不支持 等。 */
const UNKNOWN_ACTION_RE = /unknown|no\s*such\s*action|invalid\s*action|not\s*implemented|不支持|未实现|未知动作/i;
function isUnknownAction(frame) {
  if (!frame || typeof frame !== 'object') return false;
  if (Number(frame.retcode) === 1404) return true;
  return UNKNOWN_ACTION_RE.test(`${frame.wording ?? ''} ${frame.message ?? ''} ${frame.msg ?? ''}`);
}
const isOkFrame = (frame) => !!frame && frame.status === 'ok' && (frame.retcode === undefined || Number(frame.retcode) === 0);

/** 收藏表情列表归一：NapCat 的 emojiId / emojiMd5 也认，桥接侧统一读 emoji_id / md5 / resId / url / desc。 */
export function normalizeFaceList(data) {
  if (!Array.isArray(data)) return data;
  return data.map((it) => {
    if (!it || typeof it !== 'object') return it;
    const emojiId = String(it.emoji_id ?? it.emojiId ?? it.id ?? '').trim();
    return {
      ...it,
      emoji_id: emojiId,
      resId: String(it.resId ?? it.res_id ?? emojiId).trim(),
      md5: String(it.md5 ?? it.emojiMd5 ?? it.fileMd5 ?? '').trim().toUpperCase(),
      url: String(it.url ?? it.emojiUrl ?? it.fileUrl ?? '').trim(),
      desc: String(it.desc ?? it.emojiDesc ?? it.remark ?? '').trim(),
    };
  });
}

/** `base64://…` → 临时文件（NapCat 的 add_custom_face 要本地路径）。返回 null 表示不是 base64。 */
function faceFileToTemp(file) {
  const m = /^base64:\/\/([\s\S]*)$/.exec(String(file ?? ''));
  if (!m) return null;
  const buf = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
  if (!buf.length) return null;
  const p = path.join(os.tmpdir(), `qq-face-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.img`);
  fs.writeFileSync(p, buf);
  return p;
}

/** OneBot 11 文本消息段（与 @snowluma/sdk 的 text() 同形）。 */
export function text(value) {
  return { type: 'text', data: { text: String(value ?? '') } };
}

export class OneBot11Client {
  constructor(options = {}) {
    const opts = { ...DEFAULTS, ...options };
    this.url = String(opts.url ?? '');
    this.accessToken = opts.accessToken ? String(opts.accessToken) : '';
    this.reconnect = opts.reconnect !== false;
    this.requestTimeoutMs = Number(opts.requestTimeoutMs) || DEFAULTS.requestTimeoutMs;
    this.connectWaitMs = Number(opts.connectWaitMs) || DEFAULTS.connectWaitMs;
    this.minBackoffMs = Number(opts.minBackoffMs) || DEFAULTS.minBackoffMs;
    this.maxBackoffMs = Number(opts.maxBackoffMs) || DEFAULTS.maxBackoffMs;

    this.ws = null;
    this.seq = 0;
    this.pending = new Map();       // echo -> { resolve, reject, timer }
    // 注意：notice 是「按 notice_type 分组的对象」，所以通用订阅单独放 noticeAll，
    // 不能让 _emit 去遍历对象（那会 TypeError —— 协议测试抓过一次）。
    this.handlers = { open: [], close: [], error: [], private: [], group: [], noticeAll: [], notice: {} };
    this.connected = false;
    this.closedByUs = false;
    this.backoffMs = this.minBackoffMs;
    this.reconnectTimer = null;
    this.logTag = opts.logTag ? `[onebot11:${opts.logTag}]` : '[onebot11]';
    this.onLog = typeof opts.onLog === 'function' ? opts.onLog : null;
  }

  // ── 事件注册（方法名与 @snowluma/sdk 对齐）────────────────────────────────
  on(event, handler) {
    if (!this.handlers[event] || typeof handler !== 'function') return this;
    this.handlers[event].push(handler);
    return this;
  }

  onPrivateMessage(handler) { return this.on('private', handler); }
  onGroupMessage(handler) { return this.on('group', handler); }

  onNotice(noticeType, handler) {
    if (typeof handler !== 'function') return this;
    (this.handlers.notice[noticeType] ??= []).push(handler);
    return this;
  }

  _emit(event, payload) {
    const list = this.handlers[event];
    if (!Array.isArray(list)) return;   // notice 是对象、不是数组，这里必须挡住
    for (const handler of list) {
      try { handler(payload); } catch (error) { this._log('handler error', error?.message ?? error); }
    }
  }

  _log(...args) {
    if (this.onLog) { try { this.onLog(...args); } catch {} }
  }

  // ── 连接 ──────────────────────────────────────────────────────────────────
  _buildUrl() {
    if (!this.accessToken) return this.url;
    try {
      const u = new URL(this.url);
      if (!u.searchParams.has('access_token')) u.searchParams.set('access_token', this.accessToken);
      return u.toString();
    } catch {
      const sep = this.url.includes('?') ? '&' : '?';
      return `${this.url}${sep}access_token=${encodeURIComponent(this.accessToken)}`;
    }
  }

  /** 日志用的脱敏 URL（永不打印 token）。 */
  _maskedUrl() {
    try {
      const u = new URL(this._buildUrl());
      if (u.searchParams.has('access_token')) u.searchParams.set('access_token', '***');
      return u.toString();
    } catch { return this.url; }
  }

  /** 连接并等待 open；失败时 reject（但会继续后台重连，与 SDK 行为一致）。 */
  connect() {
    if (this.connected || this.ws) return Promise.resolve();
    this.closedByUs = false;
    return new Promise((resolve, reject) => {
      let settled = false;
      let socket;
      this._log('连接中', this._maskedUrl());
      try {
        socket = new WebSocket(this._buildUrl());
      } catch (error) {
        this._log('WebSocket 构造失败:', error?.message ?? error);
        reject(error);
        return;
      }
      this.ws = socket;

      socket.addEventListener('open', () => {
        this.connected = true;
        this.backoffMs = this.minBackoffMs;
        if (!settled) { settled = true; resolve(); }
        this._emit('open');
      });

      socket.addEventListener('message', (event) => {
        this._handleFrame(event.data);
      });

      socket.addEventListener('error', (event) => {
        // Node 的 ErrorEvent 直接 console.log 出来是 {}，必须显式取字段，否则排障只剩"错误: {}"。
        const detail = event?.message || event?.error?.message || (event?.error ? String(event.error) : '') || event?.type || 'WebSocket error';
        const error = event?.error instanceof Error ? event.error : new Error(detail);
        if (!settled) { settled = true; reject(error); }
        this._emit('error', error);
      });

      socket.addEventListener('close', (event) => {
        const info = { code: event?.code, reason: event?.reason, wasClean: event?.wasClean };
        this.connected = false;
        this.ws = null;
        this._rejectAllPending(new Error(`WebSocket closed (code=${info.code ?? '?'})`));
        if (!settled) { settled = true; reject(new Error(`WebSocket closed before opening (code=${info.code ?? '?'}${info.reason ? `, reason=${info.reason}` : ''}, wasClean=${info.wasClean ?? '?'})`)); }
        this._emit('close', info);
        if (this.reconnect && !this.closedByUs) this._scheduleReconnect();
      });
    });
  }

  _scheduleReconnect() {
    if (this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.maxBackoffMs, Math.round(this.backoffMs * 2));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((error) => this._log('重连失败', error?.message ?? error));
    }, delay);
    if (typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref();
  }

  close() {
    this.closedByUs = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    try { this.ws?.close(); } catch {}
    this.ws = null;
    this.connected = false;
  }

  // ── 收发 ──────────────────────────────────────────────────────────────────
  _handleFrame(raw) {
    let frame;
    try { frame = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')); }
    catch { return; }

    // 响应帧：有 echo 就是某个请求的结果
    if (frame.echo !== undefined && frame.echo !== null) {
      const entry = this.pending.get(String(frame.echo));
      if (!entry) return;
      this.pending.delete(String(frame.echo));
      clearTimeout(entry.timer);
      // ★ 永远把**整个信封**交给调用方：@snowluma/sdk 的 request() 就是这个语义
      //   （失败不抛错、由调用方查 status/retcode）。是否算失败由 call() 决定。
      entry.resolve(frame);
      return;
    }

    // 事件帧
    switch (frame.post_type) {
      case 'message':
        if (frame.message_type === 'private') this._emit('private', frame);
        else if (frame.message_type === 'group') this._emit('group', frame);
        break;
      case 'notice':
        this._emit('noticeAll', frame);
        if (frame.notice_type) {
          for (const handler of this.handlers.notice[frame.notice_type] ?? []) {
            try { handler(frame); } catch (error) { this._log('notice handler error', error?.message ?? error); }
          }
        }
        break;
      default:
        break; // meta_event / message_sent 等暂不处理
    }
  }

  _rejectAllPending(error) {
    for (const [echo, entry] of this.pending) {
      clearTimeout(entry.timer);
      try { entry.reject(error); } catch {}
      this.pending.delete(echo);
    }
  }

  /**
   * 等网关就绪（最多 connectWaitMs）。
   * 为什么需要：桥接启动时会立刻做一些动作（预热收藏表情库等），而 WS 还在握手中；
   * 旧 SDK 的行为是"排队等连上"，直接抛"未连接"会让启动期的那几次调用白失败一次。
   */
  async _waitReady(timeoutMs = this.connectWaitMs) {
    if (this.connected) return;
    if (this.closedByUs) throw new Error('客户端已关闭');
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (!this.connected) {
      if (this.closedByUs) throw new Error('客户端已关闭');
      if (!this.ws && !this.reconnectTimer) {
        try { await this.connect(); } catch { /* 等下一轮回环 */ }
        if (this.connected) return;
      }
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!this.connected) throw new Error(`未连接：等待网关就绪超时（${timeoutMs}ms）`);
  }

  /**
   * 底层调用：resolve **整个响应信封** `{status, retcode, data, wording}`；
   * 只在传输层出错（没连上 / 超时 / socket 挂了）时 reject。失败语义交给调用方。
   */
  async _request(action, params = {}, options = {}) {
    await this._waitReady(options.connectWaitMs);
    if (!this.ws || !this.connected) throw new Error(`未连接：无法调用 ${action}`);
    const echo = `ob${++this.seq}`;
    const timeoutMs = Number(options.timeoutMs) || this.requestTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo);
        reject(new Error(`OneBot ${action} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      // ★ 这里**不能** unref()：unref 的定时器不阻止进程退出，等待中的请求会被静默抛弃
      //   （协议测试里表现为 "unsettled top-level await"）。只有重连定时器可以 unref。
      this.pending.set(echo, { resolve, reject, timer, action });
      try {
        this.ws.send(JSON.stringify({ action, params, echo }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(echo);
        reject(error);
      }
    });
  }

  /**
   * 与 @snowluma/sdk 的 request() 同语义：返回**整个信封**，失败**不**抛错。
   * 桥接里 `bot.request('fetch_custom_face_detail', …)` 就是这么用的：
   *   const response = await bot.request(...); if (response.status !== 'ok' || response.retcode !== 0) …
   */
  request(action, params = {}) { return this._requestCompat(action, params); }

  /** 返回 `data`；失败（status 非 ok 或 retcode 非 0）抛错，错误上挂原始信封便于排障。 */
  async call(action, params = {}, options = {}) {
    const frame = await this._requestCompat(action, params, options);
    const bad = !frame || frame.status !== 'ok' || (frame.retcode !== undefined && frame.retcode !== 0);
    if (bad) {
      const err = new Error(`OneBot ${action} 失败: ${frame?.wording || frame?.message || frame?.retcode || frame?.status || 'unknown'}`);
      err.retcode = frame?.retcode;
      err.action = action;
      err.frame = frame;
      throw err;
    }
    return frame.data;
  }

  /** 与 @snowluma/sdk 的 raw() 同语义：返回 `data`。 */
  raw(action, params = {}) { return this.call(action, params); }

  // ── 网关兼容层 ────────────────────────────────────────────────────────────
  /** 帧里的错误文本（判断"不认识这个动作"用）。 */
  static _errText(frame) {
    return `${frame?.wording ?? ''} ${frame?.message ?? ''} ${frame?.msg ?? ''} ${frame?.data?.message ?? ''}`.trim();
  }

  /** `modify_custom_face` → NapCat `set_custom_face_desc` 需要的 res_id/md5（要先去表情列表里查）。 */
  async _faceDescParams({ emoji_id, desc } = {}) {
    if (emoji_id === undefined || emoji_id === null || emoji_id === '') return null;
    try {
      const frame = await this._request('fetch_custom_face_detail', { count: 300 });
      const list = normalizeFaceList(frame?.data) ?? [];
      const hit = Array.isArray(list) ? list.find((x) => String(x?.emoji_id) === String(emoji_id)) : null;
      if (!hit?.resId) return null;
      const numId = Number(emoji_id);
      return { emoji_id: Number.isFinite(numId) && String(numId) === String(emoji_id) ? numId : emoji_id, res_id: hit.resId, md5: hit.md5 || '', desc: String(desc ?? '') };
    } catch {
      return null;   // 拿不到就不试这个变体，让原始动作的错误照常返回
    }
  }

  /**
   * 生成候选序列并逐个试：第一个变体就是原动作原参数，所以 SnowLuma 上等价于"没有兼容层"。
   * retryIf 只对"网关不认识/参数形态不对"这类可换名换参的错误放行，真错误原样返回。
   */
  async _variantsFor(action, params = {}) {
    if (action === 'add_custom_face') {
      const out = [{ action, params }];
      const tmp = faceFileToTemp(params?.file);
      if (tmp) {
        out.push({
          action,
          params: { ...params, file: tmp },
          cleanup: () => { try { fs.unlinkSync(tmp); } catch { /* 临时文件删不掉不影响流程 */ } },
          // SnowLuma 收 base64；NapCat 会去 stat 这个"路径"而报文件类错误 → 这时换成临时文件
          retryIf: (f) => isUnknownAction(f) || /ENOENT|no such file|not exist|stat|路径|文件/i.test(OneBot11Client._errText(f)),
        });
      }
      return out;
    }
    if (action === 'modify_custom_face') {
      const descParams = await this._faceDescParams(params);
      const out = [{ action, params }];
      if (descParams) out.push({ action: 'set_custom_face_desc', params: descParams });
      return out;
    }
    // 拍一拍：NapCat 的组/私聊拍一拍可能叫 send_poke / friend_poke
    if (action === 'group_poke') return [{ action, params }, { action: 'send_poke', params }];
    if (action === 'send_poke') return [{ action, params }, { action: 'friend_poke', params }];
    return [{ action, params }];
  }

  async _requestCompat(action, params = {}, options = {}) {
    const variants = await this._variantsFor(action, params);
    let lastFrame = null;
    for (let i = 0; i < variants.length; i++) {
      const v = variants[i];
      let frame;
      try {
        frame = await this._request(v.action, v.params ?? {}, options);
      } finally {
        if (typeof v.cleanup === 'function') v.cleanup();
      }
      // 返回字段归一（NapCat vs SnowLuma）
      if (action === 'fetch_custom_face_detail' && Array.isArray(frame?.data)) {
        frame = { ...frame, data: normalizeFaceList(frame.data) };
      }
      if (action === 'add_custom_face' && frame?.data && typeof frame.data === 'object') {
        frame = { ...frame, data: { ...frame.data, emoji_id: String(frame.data.emoji_id ?? frame.data.emojiId ?? '') } };
      }
      lastFrame = frame;
      if (isOkFrame(frame)) {
        if (v.action !== action) this._log(`兼容层：${action} → ${v.action} 成功`);
        return frame;
      }
      // ★ 由「下一个变体」决定要不要换：retryIf 描述的是"我什么时候该被尝试"。
      //   第一版写成看当前变体的 retryIf，结果 base64 那条变体没有 retryIf →
      //   文件类错误被当成终态直接返回，换临时文件的那次重试永远没发生（回归测试抓到的）。
      const next = variants[i + 1];
      const retry = next ? (typeof next.retryIf === 'function' ? next.retryIf(frame) : isUnknownAction(frame)) : false;
      if (!retry) return frame;
      this._log(`兼容层：${v.action} 不被当前网关识认，换变体重试（${action}）：${OneBot11Client._errText(frame).slice(0, 120)}`);
    }
    return lastFrame;
  }

  // ── 常用动作（与 @snowluma/sdk 方法名对齐）──────────────────────────────
  getLoginInfo() { return this.call('get_login_info'); }
  getStatus() { return this.call('get_status'); }
  getVersionInfo() { return this.call('get_version_info'); }
  sendPrivateMessage(userId, message) { return this.call('send_private_msg', { user_id: Number(userId), message }); }
  sendGroupMessage(groupId, message) { return this.call('send_group_msg', { group_id: Number(groupId), message }); }
  getGroupMemberInfo(groupId, userId) { return this.call('get_group_member_info', { group_id: Number(groupId), user_id: Number(userId) }); }
  getGroupMemberList(groupId) { return this.call('get_group_member_list', { group_id: Number(groupId) }); }
  getMessage(messageId) { return this.call('get_msg', { message_id: Number(messageId) }); }
  getImage({ file }) { return this.call('get_image', { file }); }

  /**
   * 收藏表情实体。动作名 `fetch_custom_face_detail` 在 SnowLuma 与 NapCat 上**同名**，
   * 但返回值字段不同（NapCat 是 emojiId，SnowLuma 是 emoji_id）—— 已在兼容层里归一。
   */
  fetchFaceEntity(faceId) { return this.call('fetch_custom_face_detail', { emoji_id: faceId }); }
}
