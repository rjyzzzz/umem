import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';

/**
 * 创建真实的 OneBot v11 客户端。
 * HTTP 调用走 Node 内置 http/https，WS 走 Node 22 内置的 global WebSocket。
 * 所有错误只暴露 action 与状态码，绝不打印 accessToken。
 */
export function createOneBotClient({
  httpUrl,
  wsUrl,
  accessToken,
  // ★ 上游「半死」（TCP 通但不返回）时，没有超时的 Promise 会永远挂起，
  //   采集循环静默卡死且不报错。默认 15s，可用参数覆盖（测试用更短的值）。
  requestTimeoutMs = 15_000,
  // ★ 响应体上限：不能只信 Content-Length（可以缺失或撒谎），必须累计实际字节数。
  maxResponseBytes = 4 * 1024 * 1024,
}) {
  const emitter = new EventEmitter();
  let ws = null;
  let running = false;
  let reconnectTimer = null;
  let reconnectDelay = 1000;

  const headers = { Authorization: `Bearer ${accessToken}` };

  function buildWsUrl() {
    const url = new URL(wsUrl);
    if (!url.searchParams.has('access_token')) {
      url.searchParams.set('access_token', accessToken);
    }
    return url.href;
  }

  // ★ 原先这里写成 `(await import('node:https'))`，但它在 `new Promise(executor)` 里，
  //   而 Promise 的 executor 不是 async 函数 —— 直接是 SyntaxError: Unexpected reserved word。
  //   改为顶层 import 后按协议选择。
  function pickModule(url) {
    return url.protocol === 'https:' ? https : http;
  }

  async function call(action, params = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(action, httpUrl);
      const body = JSON.stringify(params);
      const mod = pickModule(url);

      let settled = false;
      let timer = null;

      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (err) reject(err);
        else resolve(value);
      };

      const tooLarge = (detail) =>
        finish(new Error(`OneBot API ${action} 响应体过大（${detail}，上限 ${maxResponseBytes} 字节）`));

      const req = mod.request(
        url,
        {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
        },
        (res) => {
          // 先看响应头：明显超限就直接掐掉，不必把数据读进来
          const declared = Number(res.headers['content-length']);
          if (Number.isFinite(declared) && declared > maxResponseBytes) {
            res.destroy();
            req.destroy();
            tooLarge(`Content-Length ${declared}`);
            return;
          }

          const chunks = [];
          let total = 0;

          res.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxResponseBytes) {
              // 头里没写或写少了：累计到超限立刻销毁，避免内存被持续吃掉
              res.destroy();
              req.destroy();
              tooLarge(`实际 ${total} 字节`);
              return;
            }
            chunks.push(chunk);
          });

          res.on('error', (err) => {
            finish(new Error(`OneBot API ${action} 响应流中断: ${err.message}`));
          });

          res.on('end', () => {
            if (settled) return;
            const text = Buffer.concat(chunks).toString('utf8');
            if (res.statusCode < 200 || res.statusCode >= 300) {
              finish(new Error(`OneBot API ${action} failed with status ${res.statusCode}`));
              return;
            }
            try {
              finish(null, JSON.parse(text));
            } catch {
              finish(new Error(`OneBot API ${action} returned invalid JSON`));
            }
          });
        }
      );

      req.on('error', (err) => {
        // 超时是用 req.destroy() 触发的，此时真正的错误已由 timer 给出，这里不覆盖
        finish(new Error(`OneBot API ${action} 请求失败: ${err.message}`));
      });

      // 整体超时：覆盖「连接 + 等待响应 + 读响应体」全过程。
      // 只设 socket idle timeout 不够 —— 上游可以一直以极慢速度吐字节，永远不触发 idle。
      timer = setTimeout(() => {
        const err = new Error(`OneBot API ${action} 超时（超过 ${requestTimeoutMs}ms 无完整响应）`);
        try { req.destroy(); } catch { /* 已结束 */ }
        finish(err);
      }, requestTimeoutMs);
      timer.unref?.();

      req.write(body);
      req.end();
    });
  }

  function scheduleReconnect() {
    if (!running || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (running) connect();
    }, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
  }

  function connect() {
    if (!running) return;
    try {
      ws = new WebSocket(buildWsUrl());
      ws.onopen = () => {
        reconnectDelay = 1000;
      };
      ws.onmessage = (event) => {
        let payload;
        try {
          payload = JSON.parse(event.data);
        } catch {
          return;
        }
        emitter.emit('event', payload);
      };
      ws.onclose = () => {
        ws = null;
        scheduleReconnect();
      };
      ws.onerror = () => {
        try {
          ws?.close();
        } catch {
          // ignore
        }
      };
    } catch {
      scheduleReconnect();
    }
  }

  return {
    async start() {
      if (running) return;
      running = true;
      reconnectDelay = 1000;
      connect();
    },
    async stop() {
      running = false;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws) {
        try {
          ws.close();
        } catch {
          // ignore
        }
        ws = null;
      }
    },
    onEvent(handler) {
      emitter.on('event', handler);
    },
    call,
    async getGroupList() {
      const resp = await this.call('get_group_list');
      return Array.isArray(resp) ? resp : resp?.data ?? [];
    },
    async getFriendList() {
      const resp = await this.call('get_friend_list');
      return Array.isArray(resp) ? resp : resp?.data ?? [];
    },
    async getSelfInfo() {
      const resp = await this.call('get_login_info');
      if (resp && typeof resp === 'object' && 'user_id' in resp) return resp;
      return resp?.data ?? {};
    },
  };
}

/**
 * 测试用桩客户端，不连任何网络。
 * 启动后会按顺序派发 events 里的 OneBot 事件。
 */
export function createStubOneBot({ groups = [], friends = [], events = [] } = {}) {
  const emitter = new EventEmitter();
  let started = false;
  const timers = [];

  return {
    async start() {
      if (started) return;
      started = true;
      events.forEach((ev, i) => {
        timers.push(setTimeout(() => {
          emitter.emit('event', ev);
        }, i * 5));
      });
    },
    async stop() {
      started = false;
      while (timers.length) {
        clearTimeout(timers.pop());
      }
      emitter.removeAllListeners('event');
    },
    onEvent(handler) {
      emitter.on('event', handler);
    },
    async call(action, params = {}) {
      if (action === 'get_group_list') return groups;
      if (action === 'get_friend_list') return friends;
      if (action === 'get_login_info') return { user_id: 1540754935, nickname: '大肥鱼' };
      throw new Error(`Stub OneBot: unsupported action "${action}"`);
    },
    getGroupList() {
      return this.call('get_group_list');
    },
    getFriendList() {
      return this.call('get_friend_list');
    },
    getSelfInfo() {
      return this.call('get_login_info');
    },
  };
}
