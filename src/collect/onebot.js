import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';

/**
 * 创建真实的 OneBot v11 客户端。
 * HTTP 调用走 Node 内置 http/https，WS 走 Node 22 内置的 global WebSocket。
 * 所有错误只暴露 action 与状态码，绝不打印 accessToken。
 */
export function createOneBotClient({ httpUrl, wsUrl, accessToken }) {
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
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (res.statusCode < 200 || res.statusCode >= 300) {
              reject(new Error(`OneBot API ${action} failed with status ${res.statusCode}`));
              return;
            }
            try {
              resolve(JSON.parse(text));
            } catch (err) {
              reject(new Error(`OneBot API ${action} returned invalid JSON`));
            }
          });
        }
      );

      req.on('error', (err) => reject(err));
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
