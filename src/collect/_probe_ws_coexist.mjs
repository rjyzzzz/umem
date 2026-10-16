// 测试：能否在桥接已连接的情况下，再加一个 WS 客户端收事件？
// 关键：不能把桥接的连接挤掉（那会让机器人掉线）
import { readFileSync } from 'node:fs';

const cfg = JSON.parse(readFileSync('D:/dsh/qq-bridge/config.json', 'utf8'));
const token = cfg.snowluma.accessToken;
const WS_URL = `ws://127.0.0.1:3001/?access_token=${encodeURIComponent(token)}`;

console.log('=== 第二客户端 WS 共存测试 ===\n');

const events = [];
let opened = false;

const ws = new WebSocket(WS_URL);

ws.onopen = () => {
  opened = true;
  console.log('  ✅ 第二客户端已连接');
};

ws.onmessage = (ev) => {
  try {
    const j = JSON.parse(ev.data);
    events.push(j);
    // 只打印事件类型，避免泄露内容
    const t = j.post_type ?? j.echo ?? 'unknown';
    console.log(`  📨 收到事件: post_type=${t} ${j.message_type ?? ''} ${j.notice_type ?? ''}`);
  } catch {
    events.push({ raw: String(ev.data).slice(0, 60) });
  }
};

ws.onclose = (e) => {
  console.log(`  ⚠️ 连接关闭 code=${e.code} reason=${e.reason || '(无)'}`);
};

ws.onerror = () => {
  console.log('  ❌ WS 错误');
};

// 等 25 秒，期间请用户发一条 QQ 消息做测试
setTimeout(() => {
  console.log(`\n=== 结果 ===`);
  console.log(`  连接成功   : ${opened}`);
  console.log(`  收到事件数 : ${events.length}`);
  try { ws.close(); } catch {}
  process.exit(0);
}, 25000);

console.log('  已连接，等待 25 秒……');
console.log('  （期间请在 QQ 里给机器人发一条消息，测试第二客户端能否收到）\n');
