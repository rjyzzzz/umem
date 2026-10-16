// 探测 SnowLuma/OneBot 支持哪些取消息的 API（决定第 4 步设计）
import { readFileSync } from 'node:fs';

const cfg = JSON.parse(readFileSync('D:/dsh/qq-bridge/config.json', 'utf8'));
const token = cfg.snowluma.accessToken;
const HTTP = cfg.snowluma.httpUrl || 'http://127.0.0.1:3000';

async function call(action, params = {}) {
  try {
    const r = await fetch(`${HTTP}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(params),
    });
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch { /* 非 JSON */ }
    return { http: r.status, json: j, text };
  } catch (e) {
    return { http: 0, error: e.message };
  }
}

/** 摘要显示，避免打印大量隐私内容 */
function brief(res, maxLen = 240) {
  if (res.error) return `FAIL ${res.error}`;
  if (!res.json) return `HTTP ${res.http} 非JSON: ${res.text.slice(0, 80)}`;
  const { status, retcode, data, wording } = res.json;
  if (retcode !== 0 && retcode !== undefined) {
    return `retcode=${retcode} wording=${wording ?? ''} data=${JSON.stringify(data).slice(0, 100)}`;
  }
  if (Array.isArray(data)) {
    return `✅ ${data.length} 条  样例=${JSON.stringify(data[0]).slice(0, maxLen)}`;
  }
  if (data && typeof data === 'object') {
    return `✅ ${JSON.stringify(data).slice(0, maxLen)}`;
  }
  return `✅ ${String(data).slice(0, maxLen)}`;
}

console.log('=== OneBot API 能力探测 ===');
console.log(`HTTP 端点: ${HTTP}\n`);

// 基础
const probes = [
  ['get_login_info', {}],
  ['get_group_list', {}],
  ['get_friend_list', {}],
  ['get_status', {}],
  ['get_version_info', {}],
];

for (const [a, p] of probes) {
  const r = await call(a, p);
  console.log(`  ${a.padEnd(26)} ${brief(r)}`);
}

// 找几个群/好友，再试历史消息
const gl = await call('get_group_list');
const groups = Array.isArray(gl.json?.data) ? gl.json.data : [];
const fl = await call('get_friend_list');
const friends = Array.isArray(fl.json?.data) ? fl.json.data : [];

console.log(`\n=== 历史消息类 API ===`);
const gid = groups[0]?.group_id;
const uid = friends[0]?.user_id;

const hist = [
  ['get_group_msg_history', gid ? { group_id: gid, count: 3 } : null],
  ['get_friend_msg_history', uid ? { user_id: uid, count: 3 } : null],
  ['get_msg', { message_id: 1 }],
  ['get_group_member_list', gid ? { group_id: gid } : null],
  ['get_group_info', gid ? { group_id: gid } : null],
  ['get_stranger_info', uid ? { user_id: uid } : null],
];
for (const [a, p] of hist) {
  if (!p) { console.log(`  ${a.padEnd(26)} (跳过：没有可用的 group_id/user_id)`); continue; }
  const r = await call(a, p);
  console.log(`  ${a.padEnd(26)} ${brief(r, 300)}`);
}

console.log(`\n=== 可用目标 ===`);
console.log(`  群 ${groups.length} 个:`);
for (const g of groups) console.log(`     ${g.group_id}  ${g.group_name ?? ''}`);
console.log(`  好友 ${friends.length} 个:`);
for (const f of friends.slice(0, 10)) console.log(`     ${f.user_id}  ${f.nickname ?? f.remark ?? ''}`);
