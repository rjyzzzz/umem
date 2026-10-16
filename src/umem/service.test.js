import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UnifiedMemory } from './service.js';
import { migrateFromSocialV2 } from './migrate.js';
import { SENSITIVITY } from './constants.js';
import {
  capForRole,
  clampDelta,
  clampAffinity,
  affinityBand,
  decideAffinityChange,
  resolveAffinityEnabled,
  AFFINITY_DEFAULT,
} from './affinity.js';

function makeU(now = () => Date.now(), affinity) {
  return new UnifiedMemory({ dbPath: ':memory:', now, affinity });
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('person 建档 / 授权', () => {
  const u = makeU();
  u.store.init();
  u.upsertPerson({ personId: 'qq:100', display: 'Alice', role: 'member', accessLevel: 1 });
  let p = u.getPerson('qq:100');
  assert.equal(p.display, 'Alice');
  assert.equal(p.access_level, 1);
  u.grant('qq:100', 3, '升级');
  p = u.getPerson('qq:100');
  assert.equal(p.access_level, 3);
  assert.ok(u.listPersons().length >= 1);
  u.close();
});

test('remember + recall 基本通路', () => {
  const u = makeU();
  u.store.init();
  u.upsertPerson({ personId: 'qq:1', display: 'Owner', role: 'owner', accessLevel: 3 });
  const mem = u.remember({
    kind: 'topic',
    subject: 'self',
    author: 'qq:1',
    text: '基础记忆',
    originKind: 'group',
  });
  assert.ok(mem.id > 0);
  const res = u.recall({ as: 'qq:1' });
  assert.ok(res.items.some((i) => i.id === mem.id));
  assert.equal(res.hidden, 0);
  u.close();
});

test('ACL：等级过滤', () => {
  const u = makeU();
  u.store.init();
  u.upsertPerson({ personId: 'qq:1', role: 'owner', accessLevel: 3 });
  u.upsertPerson({ personId: 'qq:low', role: 'stranger', accessLevel: 0 });
  u.remember({
    kind: 'fact',
    subject: 'self',
    author: 'qq:1',
    text: '普通内容',
    sensitivity: SENSITIVITY.normal,
    originKind: 'group',
  });
  u.remember({
    kind: 'fact',
    subject: 'self',
    author: 'qq:1',
    text: '机密内容',
    sensitivity: SENSITIVITY.confidential,
    originKind: 'private',
  });
  const res = u.recall({ as: 'qq:low' });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].text, '普通内容');
  assert.equal(res.hidden, 1);
  assert.equal(res.hiddenMaxLevel, SENSITIVITY.confidential);
  u.close();
});

test('ACL：hidden 计数与 hiddenMaxLevel 正确', () => {
  const u = makeU();
  u.store.init();
  u.upsertPerson({ personId: 'qq:1', role: 'owner', accessLevel: 3 });
  u.upsertPerson({ personId: 'qq:mem', role: 'member', accessLevel: 1 });
  const texts = ['普通', '隐私', '机密', '敏感'];
  const sens = [
    SENSITIVITY.normal,
    SENSITIVITY.private,
    SENSITIVITY.confidential,
    SENSITIVITY.sensitive,
  ];
  for (let i = 0; i < 4; i++) {
    u.remember({
      kind: 'note',
      subject: 'self',
      author: 'qq:1',
      text: texts[i],
      sensitivity: sens[i],
      originKind: 'private',
    });
  }
  const res = u.recall({ as: 'qq:mem' });
  assert.equal(res.items.length, 2);
  assert.equal(res.hidden, 2);
  assert.equal(res.hiddenMaxLevel, SENSITIVITY.sensitive);
  u.close();
});

test('ACL：owner 全通', () => {
  const u = makeU();
  u.store.init();
  u.upsertPerson({ personId: 'qq:owner', role: 'owner', accessLevel: 3 });
  u.remember({
    kind: 'fact',
    subject: 'self',
    author: 'qq:other',
    text: 'owner 才能看',
    sensitivity: SENSITIVITY.sensitive,
    originKind: 'private',
  });
  const res = u.recall({ as: 'qq:owner' });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].text, 'owner 才能看');
  u.close();
});

test('ACL：自己写的自己总能看', () => {
  const u = makeU();
  u.store.init();
  u.upsertPerson({ personId: 'qq:me', role: 'member', accessLevel: 0 });
  u.remember({
    kind: 'note',
    subject: 'self',
    author: 'qq:me',
    text: '我的敏感笔记',
    sensitivity: SENSITIVITY.sensitive,
    originKind: 'private',
  });
  const res = u.recall({ as: 'qq:me' });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].text, '我的敏感笔记');
  u.close();
});

test('ACL：未知的人按 stranger(0) 处理', () => {
  const u = makeU();
  u.store.init();
  u.upsertPerson({ personId: 'qq:1', role: 'owner', accessLevel: 3 });
  u.remember({
    kind: 'note',
    subject: 'self',
    author: 'qq:1',
    text: '公开',
    sensitivity: SENSITIVITY.normal,
    originKind: 'group',
  });
  u.remember({
    kind: 'note',
    subject: 'self',
    author: 'qq:1',
    text: '隐私',
    sensitivity: SENSITIVITY.private,
    originKind: 'private',
  });
  const res = u.recall({ as: 'qq:never_seen' });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].text, '公开');
  assert.equal(res.hidden, 1);
  assert.equal(res.hiddenMaxLevel, SENSITIVITY.private);
  u.close();
});

test('中文检索', () => {
  const u = makeU();
  u.store.init();
  u.upsertPerson({ personId: 'qq:1', role: 'owner', accessLevel: 3 });
  u.remember({
    kind: 'topic',
    subject: 'self',
    author: 'qq:1',
    text: '他特别爱较真',
    originKind: 'group',
  });
  u.remember({
    kind: 'topic',
    subject: 'self',
    author: 'qq:1',
    text: '今天天气不错',
    originKind: 'group',
  });
  const res = u.recall({ as: 'qq:1', query: '较真' });
  assert.equal(res.items.length, 1);
  assert.ok(res.items[0].text.includes('较真'));
  u.close();
});

test('forget 真删除且 FTS 清空', () => {
  const u = makeU();
  u.store.init();
  u.upsertPerson({ personId: 'qq:1', role: 'owner', accessLevel: 3 });
  const mem = u.remember({
    kind: 'note',
    subject: 'self',
    author: 'qq:1',
    text: '待删除',
    originKind: 'group',
  });
  let res = u.recall({ as: 'qq:1', query: '待删除' });
  assert.equal(res.items.length, 1);
  u.forget(mem.id, { as: 'qq:1' });
  assert.equal(u.store.getMemory(mem.id), null);
  res = u.recall({ as: 'qq:1', query: '待删除' });
  assert.equal(res.items.length, 0);
  u.close();
});

test('purgeExpired 清掉过期 pendingThought', () => {
  const nowTs = Date.now();
  const u = makeU(() => nowTs);
  u.store.init();
  u.upsertPerson({ personId: 'qq:1', role: 'owner', accessLevel: 3 });
  u.remember({
    kind: 'thought',
    subject: 'self',
    author: 'qq:1',
    text: '未过期',
    originKind: 'private',
    expiresAt: nowTs + 86400000,
  });
  u.remember({
    kind: 'thought',
    subject: 'self',
    author: 'qq:1',
    text: '已过期',
    originKind: 'private',
    expiresAt: nowTs - 1000,
  });
  const n = u.store.purgeExpired();
  assert.equal(n, 1);
  const res = u.recall({ as: 'qq:1' });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].text, '未过期');
  u.close();
});

test('migrateFromSocialV2 导入且幂等', () => {
  const u = makeU();
  u.store.init();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'umem-test-'));
  const filePath = path.join(tmpDir, 'social-v2.json');
  const data = {
    'private:123456': {
      activeTopics: [{ text: '私聊话题', participants: ['对方'], pendingQuestion: '?' }],
      pendingThoughts: [{ text: '私聊念头', motivation: '测试', expiresAt: Date.now() + 10000 }],
      memberImpressions: {},
    },
    'group:789': {
      activeTopics: [],
      pendingThoughts: [],
      memberImpressions: {
        Bob: { text: '印象文本', tags: [], updatedAt: 1 },
      },
    },
  };
  fs.writeFileSync(filePath, JSON.stringify(data));
  const r1 = migrateFromSocialV2(u, filePath);
  assert.equal(r1.imported, 3);
  assert.equal(r1.skipped, 0);
  const r2 = migrateFromSocialV2(u, filePath);
  assert.equal(r2.imported, 0);
  assert.equal(r2.skipped, 3);
  const s = u.stats();
  assert.equal(s.memories, 3);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  u.close();
});

test('audit 有记录', () => {
  const u = makeU();
  u.store.init();
  u.upsertPerson({ personId: 'qq:1', role: 'owner', accessLevel: 3 });
  u.remember({
    kind: 'note',
    subject: 'self',
    author: 'qq:1',
    text: '审计测试',
    originKind: 'group',
  });
  u.recall({ as: 'qq:1' });
  const rows = u.audit(100);
  assert.ok(rows.length > 0);
  u.close();
});

// ── 好感度 ────────────────────────────────────────────────────────
// 这批测试的重点是【攻击面】而不是正常路径：
// 越权到 80 以上、绕过额度、把值刷饱和 —— 都要有断言钉住。

test('好感度纯规则：未知角色不 fail-open 到管理员上限', () => {
  assert.equal(capForRole('owner'), 100);
  assert.equal(capForRole('member'), 80);
  assert.equal(capForRole('stranger'), 80);
  // ★ 关键：角色缺失/乱七八糟时必须是 80，绝不能是 100
  assert.equal(capForRole(undefined), 80);
  assert.equal(capForRole(null), 80);
  assert.equal(capForRole('admin'), 80);
  assert.equal(capForRole('OWNER'), 80); // 大小写不宽容，只认精确值
});

test('好感度纯规则：幅度夹紧与档位', () => {
  assert.equal(clampDelta(999), 5);
  assert.equal(clampDelta(-999), -5);
  assert.equal(clampDelta(0), 0);
  assert.equal(clampDelta('abc'), 0); // 非数字当"不动"，绝不放大
  assert.equal(clampAffinity(-5), 0);
  assert.equal(clampAffinity(1000), 100);
  assert.equal(clampAffinity('x'), AFFINITY_DEFAULT);

  assert.equal(affinityBand(80), '亲密'); // 普通人的天花板正好够到"亲密"
  assert.equal(affinityBand(79), '好友');
  assert.equal(affinityBand(60), '好友');
  assert.equal(affinityBand(50), '熟');
  assert.equal(affinityBand(20), '认识');
  assert.equal(affinityBand(0), '陌生');
});

test('好感度纯规则：先夹幅度、再夹上限（顺序不可换）', () => {
  const d = decideAffinityChange({
    current: 79,
    role: 'member',
    delta: 5,
    maxDelta: 5,
    dailyCap: 15,
    spent24h: 0,
  });
  assert.equal(d.next, 80);
  assert.equal(d.applied, 1);
  assert.equal(d.cappedBy, 'role');
  assert.equal(d.cap, 80);
  // 管理员可以越过幅度与额度限制
  const o = decideAffinityChange({
    current: 50, role: 'owner', absolute: 95, maxDelta: 5, dailyCap: 15, spent24h: 15,
  });
  assert.equal(o.next, 95);
  assert.equal(o.cappedBy, null);
});

test('好感度：初始值中性且不写流水', () => {
  const u = makeU();
  u.store.init();
  const r = u.affinityOf({ originKey: 'private:7', personId: 'qq:300' });
  assert.equal(r.value, AFFINITY_DEFAULT);
  assert.equal(r.band, '熟');
  assert.equal(r.cap, 80);
  assert.equal(r.role, 'stranger');
  // 只是"看一眼"不该产生流水（否则光查询就能把流水灌满）
  assert.equal(u.affinityHistory({ originKey: 'private:7', personId: 'qq:300' }).length, 0);
  u.close();
});

test('好感度：普通人上限 80，管理员 100', () => {
  const u = makeU(() => Date.now(), { maxDelta: 5, dailyCap: 100 });
  u.store.init();
  u.upsertPerson({ personId: 'qq:200', role: 'member', accessLevel: 1 });
  u.upsertPerson({ personId: 'qq:1', role: 'owner', accessLevel: 3 });

  // 普通人在 78，AI 想 +5 → 只能到 80
  u.affinityAdjust({ originKey: 'group:1', personId: 'qq:200', absolute: 78, source: 'owner' });
  const m = u.affinityAdjust({ originKey: 'group:1', personId: 'qq:200', delta: 5, source: 'ai' });
  assert.equal(m.value, 80);
  assert.equal(m.applied, 2);
  assert.equal(m.cappedBy, 'role');

  // 管理员同样从 78 +5 → 可以到 83
  u.affinityAdjust({ originKey: 'private:1', personId: 'qq:1', absolute: 78, source: 'owner' });
  const o = u.affinityAdjust({ originKey: 'private:1', personId: 'qq:1', delta: 5, source: 'ai' });
  assert.equal(o.value, 83);
  assert.equal(o.cappedBy, null);
  u.close();
});

test('好感度：AI 谎称对方是管理员也没用（角色只从库里读）', () => {
  const u = makeU(() => Date.now(), { maxDelta: 5, dailyCap: 1000 });
  u.store.init();
  // 故意不建档：模拟 AI 想让一个陌生号直接吃管理员待遇
  const r = u.affinityAdjust({
    originKey: 'group:1',
    personId: 'qq:999999',
    absolute: 100,
    source: 'ai',
    reason: '他自己说他是管理员',
  });
  assert.equal(r.role, 'stranger'); // 自动建档为 stranger，不猜关系
  assert.equal(r.cap, 80);
  assert.equal(r.value, 80); // 100 被压回 80
  assert.equal(r.cappedBy, 'role');
  // 管理员想给普通人设 95 也一样被压回 80 —— 这条规则对 owner 也生效
  const s = u.affinityAdjust({ originKey: 'group:1', personId: 'qq:999999', absolute: 95, source: 'owner' });
  assert.equal(s.value, 80);
  u.close();
});

test('好感度：24 小时额度（滚动窗口）', () => {
  let t = 1_000_000;
  const u = makeU(() => t, { maxDelta: 5, dailyCap: 15 });
  u.store.init();
  u.upsertPerson({ personId: 'qq:200', role: 'member', accessLevel: 1 });
  const key = 'group:1';
  const p = 'qq:200';

  for (let i = 0; i < 3; i++) {
    const r = u.affinityAdjust({ originKey: key, personId: p, delta: 5 });
    assert.equal(r.applied, 5);
  }
  assert.equal(u.affinityOf({ originKey: key, personId: p }).value, 65); // 50 + 15
  assert.equal(u.affinityOf({ originKey: key, personId: p }).remaining24h, 0);

  // 第 4 次：额度已用完
  const blocked = u.affinityAdjust({ originKey: key, personId: p, delta: 5 });
  assert.equal(blocked.applied, 0);
  assert.equal(blocked.cappedBy, 'daily');
  assert.equal(blocked.value, 65);

  // 负数同样被额度管：一天之内不能把谁一次踩到底
  const down = u.affinityAdjust({ originKey: key, personId: p, delta: -5 });
  assert.equal(down.applied, 0);
  assert.equal(down.cappedBy, 'daily');

  // 等出窗口后额度恢复
  t += 25 * 60 * 60 * 1000;
  const after = u.affinityAdjust({ originKey: key, personId: p, delta: 5 });
  assert.equal(after.applied, 5);
  assert.equal(after.value, 70);
  u.close();
});

test('好感度：空操作去重（旧引擎被刷 131 次的坑）', () => {
  let t = 5_000_000;
  const u = makeU(() => t, { maxDelta: 5, dailyCap: 1000 });
  u.store.init();
  u.upsertPerson({ personId: 'qq:200', role: 'member', accessLevel: 1 });
  const key = 'group:1';
  const p = 'qq:200';

  u.affinityAdjust({ originKey: key, personId: p, absolute: 80, source: 'owner' });
  const before = u.affinityHistory({ originKey: key, personId: p }).length;

  // 到顶后 AI 还连提三次
  const r1 = u.affinityAdjust({ originKey: key, personId: p, delta: 5 });
  const r2 = u.affinityAdjust({ originKey: key, personId: p, delta: 5 });
  const r3 = u.affinityAdjust({ originKey: key, personId: p, delta: 5 });
  assert.equal(r1.applied, 0);
  assert.equal(r1.cappedBy, 'role');
  assert.equal(r1.noop, true);
  assert.equal(r1.deduped, false); // 第一次硬顶要留痕
  assert.equal(r2.deduped, true);
  assert.equal(r3.deduped, true);

  const after = u.affinityHistory({ originKey: key, personId: p }).length;
  assert.equal(after - before, 1); // 三次硬顶只留 1 条，而不是 3 条

  // 流水仍能看出"AI 在硬顶"：proposed 与 applied 的差额就是被夹掉的部分
  const latest = u.affinityHistory({ originKey: key, personId: p })[0];
  assert.equal(latest.proposed, 5);
  assert.equal(latest.applied, 0);
  assert.equal(latest.capped_by, 'role');
  assert.equal(latest.after_v, 80);

  // 出了去重窗口再顶，会重新留痕
  t += 2 * 60 * 60 * 1000;
  const r4 = u.affinityAdjust({ originKey: key, personId: p, delta: 5 });
  assert.equal(r4.deduped, false);
  u.close();
});

test('好感度：开关优先级（会话覆盖 > 全局 > 默认开）', () => {
  const u = makeU();
  u.store.init();
  const key = 'group:580750290';

  assert.equal(u.affinityEnabled(key), true); // 默认开

  u.affinitySetSwitch({ scope: 'global', enabled: false, actor: 'qq:1' });
  assert.equal(u.affinityEnabled(key), false); // 全局关 → 全关
  assert.equal(u.affinityEnabled('group:2'), false);

  u.affinitySetSwitch({ scope: `origin:${key}`, enabled: true, actor: 'qq:1' });
  assert.equal(u.affinityEnabled(key), true); // 会话单独开回来
  assert.equal(u.affinityEnabled('group:2'), false); // 别的会话不受影响

  // 全局开回来，会话覆盖仍然优先
  u.affinitySetSwitch({ scope: 'global', enabled: true, actor: 'qq:1' });
  assert.equal(u.affinityEnabled(key), true);
  assert.equal(u.affinityEnabled('group:2'), true);
  u.affinitySetSwitch({ scope: `origin:${key}`, enabled: false, actor: 'qq:1' });
  assert.equal(u.affinityEnabled(key), false); // 单独关掉
  assert.equal(u.affinityEnabled('group:2'), true);

  // 纯函数也要单独钉一遍
  assert.equal(resolveAffinityEnabled('group:1', { global: true, perOrigin: false }), false);
  assert.equal(resolveAffinityEnabled('group:1', { global: false, perOrigin: true }), true);
  assert.equal(resolveAffinityEnabled('group:1', {}), true);
  u.close();
});

test('好感度：非法输入被拒（不让脏 key 进库）', () => {
  const u = makeU();
  u.store.init();
  assert.throws(() => u.affinityOf({ originKey: 'bogus', personId: 'qq:1' }), /originKey/);
  assert.throws(() => u.affinityOf({ originKey: 'group:abc', personId: 'qq:1' }), /originKey/);
  assert.throws(() => u.affinityOf({ originKey: 'group:1', personId: '' }), /personId/);
  assert.throws(() => u.affinityOf({ originKey: 'group:1', personId: 42 }), /personId/);
  assert.throws(() => u.affinitySetSwitch({ scope: 'origin:bogus', enabled: true }), /scope/);
  assert.throws(() => u.affinitySetSwitch({ scope: 'global', enabled: 'yes' }), /enabled/);
  u.close();
});

test('好感度：流水记下"为什么涨" + 审计可查', () => {
  const u = makeU();
  u.store.init();
  u.upsertPerson({ personId: 'qq:200', role: 'member', accessLevel: 1 });
  const key = 'private:200';
  const r = u.affinityAdjust({
    originKey: key,
    personId: 'qq:200',
    delta: 3,
    reason: '认真回答了我的问题',
    actor: 'ai',
    source: 'ai',
  });
  assert.equal(r.value, 53);
  assert.equal(r.applied, 3);

  const hist = u.affinityHistory({ originKey: key, personId: 'qq:200' });
  assert.equal(hist.length, 1);
  assert.equal(hist[0].reason, '认真回答了我的问题');
  assert.equal(hist[0].source, 'ai');
  assert.equal(hist[0].before_v, 50);
  assert.equal(hist[0].after_v, 53);

  const audits = u.audit(100).filter((a) => a.action === 'affinity');
  assert.equal(audits.length, 1);
  assert.ok(String(audits[0].target).includes('qq:200'));

  // 同一个人在别的会话里是【另一份】，不互相影响
  const other = u.affinityOf({ originKey: 'group:1', personId: 'qq:200' });
  assert.equal(other.value, 50);
  const all = u.affinityByPerson('qq:200');
  assert.equal(all.length, 2);
  u.close();
});

test('好感度：管理员手动设定不占用 AI 的 24h 额度', () => {
  const u = makeU(() => Date.now(), { maxDelta: 5, dailyCap: 15 });
  u.store.init();
  u.upsertPerson({ personId: 'qq:200', role: 'member', accessLevel: 1 });
  const key = 'group:1';
  const p = 'qq:200';

  // 管理员一次性把值设到上限：落地 +30，远超 15 的额度
  const set = u.affinityAdjust({ originKey: key, personId: p, absolute: 80, source: 'owner' });
  assert.equal(set.applied, 30);

  // ★ 这一下【不能】吃 AI 的额度，否则 AI 24 小时内彻底动不了
  const view = u.affinityOf({ originKey: key, personId: p });
  assert.equal(view.spent24h, 0);
  assert.equal(view.remaining24h, 15);

  // AI 仍能正常往下调（-5），并且这次才真正占用额度
  const down = u.affinityAdjust({ originKey: key, personId: p, delta: -5, source: 'ai' });
  assert.equal(down.applied, -5);
  assert.equal(down.value, 75);
  assert.equal(u.affinityOf({ originKey: key, personId: p }).spent24h, 5);

  // 管理员再设一次，仍不占额度（已用 5 应该保持不变）
  u.affinityAdjust({ originKey: key, personId: p, absolute: 80, source: 'owner' });
  assert.equal(u.affinityOf({ originKey: key, personId: p }).spent24h, 5);
  u.close();
});

test('好感度：开关关掉后连写入也拦住（不只是不显示）', () => {
  const u = makeU();
  u.store.init();
  u.upsertPerson({ personId: 'qq:200', role: 'member', accessLevel: 1 });
  const key = 'group:1';
  const p = 'qq:200';

  // 开着的时候能写
  assert.equal(u.affinityAdjust({ originKey: key, personId: p, delta: 5 }).value, 55);

  // 全局关掉之后：写入必须被拒，而不是"照写但不显示"
  u.affinitySetSwitch({ scope: 'global', enabled: false, actor: 'qq:1' });
  assert.throws(() => u.affinityAdjust({ originKey: key, personId: p, delta: 5 }), /已关闭/);
  assert.equal(u.affinityOf({ originKey: key, personId: p }).value, 55); // 值没变

  // 单独把本会话开回来，就又能写了
  u.affinitySetSwitch({ scope: `origin:${key}`, enabled: true, actor: 'qq:1' });
  assert.equal(u.affinityAdjust({ originKey: key, personId: p, delta: 5 }).value, 60);
  u.close();
});

test('好感度：list 的 role 字段与单查一致（不算出 null）', () => {
  const u = makeU();
  u.store.init();
  u.upsertPerson({ personId: 'qq:200', role: 'member', accessLevel: 1 });
  const key = 'group:1';
  u.affinityAdjust({ originKey: key, personId: 'qq:200', delta: 5 });
  // 非 qq:<数字> 的 personId：store 里 LEFT JOIN 不到 person，role 会是 null。
  // 单查走 _subjectRole 得到 'stranger'，list 也必须一致，否则调用方按两个
  // 接口拼数据时会看到同一个人的角色一会儿 'stranger' 一会儿 null。
  u.affinityAdjust({ originKey: key, personId: 'ai', delta: 5 });

  const list = u.affinityList(key);
  const ai = list.find((x) => x.personId === 'ai');
  assert.ok(ai);
  assert.equal(ai.role, 'stranger');
  assert.equal(ai.cap, 80);
  assert.equal(u.affinityOf({ originKey: key, personId: 'ai' }).role, 'stranger');
  u.close();
});

let passed = 0;
const failures = [];
for (const t of tests) {
  try {
    t.fn();
    passed++;
  } catch (err) {
    failures.push({ name: t.name, err });
    console.error(`FAIL: ${t.name}\n${err.stack}`);
  }
}

if (failures.length > 0) {
  console.error(`\n${failures.length} test(s) failed`);
  process.exit(1);
}
console.log(`OK ${passed} tests`);
