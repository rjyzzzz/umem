import { UnifiedMemory } from './service.js';
import { migrateFromSocialV2 } from './migrate.js';
import { startServer } from './server.js';
import { ROLE_DEFAULT_LEVEL, levelName } from './constants.js';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_DB_PATH = process.env.UMEM_DB || 'state/umem.db';
const DEFAULT_TOKEN_PATH = process.env.UMEM_TOKEN || 'state/umem-token';
const DEFAULT_SOCIAL_V2_PATH = process.env.UMEM_SOCIAL_V2_PATH || 'state/social-v2.json';

function ensureDir(p) {
  const d = dirname(p);
  if (!existsSync(d)) mkdirSync(d, { recursive: true });
}

function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(a);
    }
  }
  return { flags, positionals };
}

function usage() {
  console.log(`用法：
  init                                    建库 + 写 schema
  serve [--port 3110]                      起服务
  person add <qq号> [--display X] [--role member] [--level 1]
  person grant <qq号> <level> [--note X]
  person list
  remember --text "..." [--kind topic] [--author qq:x] [--subject self] [--sensitivity 1] [--origin-key private:x] [--origin-kind private]
  recall --as qq:x [--q 关键词] [--kinds topic,thought] [--limit 20] [--json]
  list [--as qq:x] [--json]
  forget <id> --as qq:x
  migrate-socialv2 [--path <social-v2.json>]
  repair-dedup                         幂等修复：重扫重复行并重建索引（会打印合并/冲突统计）
  affinity list <会话key>                          某会话的全部好感度
  affinity get <会话key> <QQ号>
  affinity add <会话key> <QQ号> <Δ> [--reason X]   按增量调整（受单次幅度与 24h 额度限制）
  affinity set <会话key> <QQ号> <0~100> [--reason X]  管理员手动设定（仍受角色上限）
  affinity history <会话key> <QQ号> [--limit 50]
  affinity switch <on|off> [--note X]              全局主开关
  affinity switch <会话key> <on|off> [--note X]    单会话覆盖
  affinity switches
  stats
  audit [--limit 50]`);
}

function fail(msg, json = false) {
  if (json) {
    console.log(JSON.stringify({ ok: false, error: msg }));
  } else {
    console.error('错误：', msg);
  }
  process.exit(1);
}

function out(data, json) {
  if (json) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(data);
  }
}

/**
 * 迁移结果的对外载荷（`--json` 与人类可读输出共用同一形状）。
 * 固定字段，避免 CLI 输出与 `migrate.js` 返回值悄悄漂移。
 */
export function migrationResultPayload(result = {}, path) {
  return {
    ok: true,
    imported: result.imported,
    created: result.created,
    reactivated: result.reactivated,
    renewed: result.renewed,
    updated: result.updated,
    skipped: result.skipped,
    actualNew: result.actualNew,
    path,
  };
}

function fmtMemory(m) {
  const lv = levelName(m.sensitivity) ?? m.sensitivity;
  const parts = [
    `#${m.id} [${m.kind}] 主题:${m.subject} 作者:${m.author} 敏感:${lv}`,
  ];
  if (m.status) parts[0] += ` 状态:${m.status}`;
  parts.push(`内容：${m.text ?? '(空)'}`);
  if (m.origin_key) parts.push(`来源：${m.origin_key} (${m.origin_kind})`);
  if (m.created_at) parts.push(`时间：${new Date(m.created_at).toLocaleString('zh-CN')}`);
  return parts.join('\n');
}

function fmtPerson(p) {
  const lv = levelName(p.access_level) ?? p.access_level;
  return `${p.person_id} 显示名:${p.display ?? ''} 角色:${p.role} 可读等级:${lv}`;
}

function fmtAffinity(a) {
  return `${a.personId}（${a.role}） ${a.value}/100 ${a.band}  上限:${a.cap}  24h已用:${a.spent24h} 剩余:${a.remaining24h}`;
}

async function main() {
  const raw = process.argv.slice(2);
  if (raw.length === 0) {
    usage();
    return;
  }
  const cmd = raw[0];
  const { flags, positionals } = parseArgs(raw.slice(1));
  const json = flags.json === true;

  const dbPath = flags.db || DEFAULT_DB_PATH;
  const tokenPath = flags.token || DEFAULT_TOKEN_PATH;

  function openSvc() {
    ensureDir(dbPath);
    const svc = new UnifiedMemory({ dbPath, now: () => Date.now() });
    if (typeof svc.store?.init === 'function') {
      svc.store.init();
    }
    return svc;
  }

  try {
    if (cmd === 'init') {
      const svc = openSvc();
      svc.close();
      out({ ok: true, dbPath }, json);
      return;
    }

    if (cmd === 'serve') {
      const port = parseInt(flags.port || '3110', 10);
      const runtime = startServer({ port, dbPath, tokenPath, now: () => Date.now() });
      const actualPort = await runtime.ready;
      console.log(`umem 服务已启动：http://127.0.0.1:${actualPort}`);
      let shuttingDown = false;
      const shutdown = async (signal) => {
        if (shuttingDown) return;
        shuttingDown = true;
        try {
          await runtime.close();
        } finally {
          process.exit(signal === 'SIGINT' ? 130 : 143);
        }
      };
      process.once('SIGINT', () => { void shutdown('SIGINT'); });
      process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
      return;
    }

    if (cmd === 'person') {
      const sub = positionals[0];
      const svc = openSvc();
      try {
        if (sub === 'add') {
          const qq = positionals[1];
          if (!qq) fail('缺少 QQ 号', json);
          const personId = `qq:${qq}`;
          const role = flags.role || 'member';
          const accessLevel = flags.level !== undefined
            ? parseInt(flags.level, 10)
            : (ROLE_DEFAULT_LEVEL[role] ?? ROLE_DEFAULT_LEVEL.member);
          const p = await svc.upsertPerson({ personId, display: flags.display || qq, role, accessLevel });
          out({ ok: true, person: p }, json);
          return;
        }
        if (sub === 'grant') {
          const qq = positionals[1];
          const level = parseInt(positionals[2], 10);
          if (!qq || Number.isNaN(level)) fail('参数错误：person grant <qq号> <level>', json);
          const p = await svc.grant(`qq:${qq}`, level, flags.note || '');
          out({ ok: true, person: p }, json);
          return;
        }
        if (sub === 'list') {
          const list = await svc.listPersons();
          if (json) {
            out({ ok: true, persons: list }, true);
          } else {
            console.log(`共 ${list.length} 人`);
            for (const p of list) console.log(fmtPerson(p));
          }
          return;
        }
        fail(`未知子命令：person ${sub}`, json);
      } finally {
        svc.close();
      }
    }

    if (cmd === 'remember') {
      if (!flags.text) fail('缺少 --text', json);
      const svc = openSvc();
      try {
        const input = {
          kind: flags.kind || 'topic',
          subject: flags.subject || 'self',
          author: flags.author || 'system',
          text: flags.text,
          sensitivity: flags.sensitivity !== undefined ? parseInt(flags.sensitivity, 10) : undefined,
          originKey: flags['origin-key'] || `manual:${Date.now()}`,
          originKind: flags['origin-kind'] || 'manual',
          evidence: flags.evidence,
          evidenceRef: flags['evidence-ref'],
          extra: undefined,
          expiresAt: flags['expires-at'] !== undefined ? parseInt(flags['expires-at'], 10) : undefined,
        };
        if (flags.extra) {
          try {
            input.extra = JSON.parse(flags.extra);
          } catch {
            fail('--extra 必须是合法 JSON', json);
          }
        }
        const id = await svc.remember(input);
        out({ ok: true, id }, json);
      } finally {
        svc.close();
      }
      return;
    }

    if (cmd === 'recall') {
      if (!flags.as) fail('缺少 --as', json);
      const svc = openSvc();
      try {
        const result = await svc.recall({
          as: flags.as,
          query: flags.q,
          kinds: flags.kinds ? flags.kinds.split(',').map(s => s.trim()) : undefined,
          subject: flags.subject,
          limit: flags.limit !== undefined ? parseInt(flags.limit, 10) : 20,
        });
        if (json) {
          out({ ok: true, ...result }, true);
        } else {
          console.log(`身份：${result.as} 可读等级：${result.accessLevel} 返回 ${result.items.length} 条`);
          for (const m of result.items) console.log(fmtMemory(m));
          if (result.hidden > 0) {
            console.log(`另有 ${result.hidden} 条不可读（最高敏感 ${result.hiddenMaxLevel}）`);
          }
        }
      } finally {
        svc.close();
      }
      return;
    }

    if (cmd === 'list') {
      const svc = openSvc();
      try {
        let result;
        if (flags.as) {
          result = await svc.recall({ as: flags.as, limit: flags.limit ? parseInt(flags.limit, 10) : 100 });
        } else {
          const items = svc.store.listMemories({ limit: flags.limit ? parseInt(flags.limit, 10) : 100 });
          result = { items, hidden: 0, hiddenMaxLevel: undefined, as: 'admin', accessLevel: 99 };
        }
        if (json) {
          out({ ok: true, ...result }, true);
        } else {
          console.log(`共 ${result.items.length} 条记忆`);
          for (const m of result.items) console.log(fmtMemory(m));
        }
      } finally {
        svc.close();
      }
      return;
    }

    if (cmd === 'forget') {
      const id = parseInt(positionals[0], 10);
      if (!id || !flags.as) fail('用法：forget <id> --as qq:x', json);
      const svc = openSvc();
      try {
        await svc.forget(id, { as: flags.as });
        out({ ok: true, id }, json);
      } finally {
        svc.close();
      }
      return;
    }

    if (cmd === 'migrate-socialv2') {
      const path = flags.path || DEFAULT_SOCIAL_V2_PATH;
      const svc = openSvc();
      try {
        const result = await migrateFromSocialV2(svc, path);
        out(migrationResultPayload(result, path), json);
      } finally {
        svc.close();
      }
      return;
    }

    if (cmd === 'repair-dedup') {
      const svc = openSvc();
      try {
        // 幂等：内部按 (kind, subject, text) 重扫，合并规则与迁移 02 完全一致。
        const report = svc.store.transaction(() => svc.store.repairMemoryDedup());
        out({ ok: true, ...report }, json);
      } finally {
        svc.close();
      }
      return;
    }

    if (cmd === 'affinity') {
      const sub = positionals[0];
      const svc = openSvc();
      try {
        if (sub === 'list') {
          const key = positionals[1];
          if (!key) fail('用法：affinity list <会话key>', json);
          const items = svc.affinityList(key);
          if (json) out({ ok: true, items }, true);
          else {
            console.log(`${key} 共 ${items.length} 份好感度`);
            for (const a of items) console.log(fmtAffinity(a));
          }
          return;
        }

        if (sub === 'get') {
          const [key, qq] = [positionals[1], positionals[2]];
          if (!key || !qq) fail('用法：affinity get <会话key> <QQ号>', json);
          const a = svc.affinityOf({ originKey: key, personId: `qq:${qq}` });
          if (json) out({ ok: true, affinity: a }, true);
          else console.log(fmtAffinity(a));
          return;
        }

        if (sub === 'add' || sub === 'set') {
          const [key, qq, raw] = [positionals[1], positionals[2], positionals[3]];
          if (!key || !qq || raw === undefined) {
            fail(`用法：affinity ${sub} <会话key> <QQ号> <数值> [--reason X]`, json);
          }
          const n = Number(raw);
          if (!Number.isFinite(n)) fail('数值必须是数字', json);
          // set 走 absolute（管理员手动设定），add 走 delta（受额度与幅度约束）。
          // 两者都会在服务层被角色上限夹紧 —— 给普通人设 95 也会落回 80。
          const a = svc.affinityAdjust({
            originKey: key,
            personId: `qq:${qq}`,
            delta: sub === 'add' ? n : undefined,
            absolute: sub === 'set' ? n : undefined,
            reason: flags.reason || (sub === 'set' ? 'CLI 手动设定' : 'CLI 调整'),
            actor: flags.actor || 'cli',
            source: sub === 'set' ? 'owner' : 'ai',
          });
          if (json) out({ ok: true, affinity: a }, true);
          else {
            console.log(`${fmtAffinity(a)}`);
            const note = a.applied === 0
              ? `未变化（受限：${a.cappedBy ?? '无'}）`
              : `变化 ${a.applied > 0 ? '+' : ''}${a.applied}（提案 ${a.proposed}${a.cappedBy ? `，受限：${a.cappedBy}` : ''}）`;
            console.log(note);
          }
          return;
        }

        if (sub === 'history') {
          const [key, qq] = [positionals[1], positionals[2]];
          if (!key || !qq) fail('用法：affinity history <会话key> <QQ号>', json);
          const rows = svc.affinityHistory({
            originKey: key,
            personId: `qq:${qq}`,
            limit: flags.limit ? parseInt(flags.limit, 10) : 50,
          });
          if (json) out({ ok: true, items: rows }, true);
          else {
            console.log(`共 ${rows.length} 条变更`);
            for (const r of rows) {
              const t = new Date(r.at).toLocaleString('zh-CN');
              const capNote = r.capped_by ? ` [受限:${r.capped_by}]` : '';
              console.log(`${t} ${r.before_v}→${r.after_v} 提案:${r.proposed} 落地:${r.applied}${capNote} by ${r.actor}${r.reason ? ` · ${r.reason}` : ''}`);
            }
          }
          return;
        }

        if (sub === 'switch') {
          // 两种形态：switch <on|off> 管全局；switch <会话key> <on|off> 管单个会话
          const a1 = positionals[1];
          const a2 = positionals[2];
          const boolOf = (s) => (/^(on|true|1|开|开启)$/i.test(String(s)) ? true
            : /^(off|false|0|关|关闭)$/i.test(String(s)) ? false : null);
          let scope;
          let enabled;
          if (a2 !== undefined) {
            scope = `origin:${a1}`;
            enabled = boolOf(a2);
          } else {
            scope = 'global';
            enabled = boolOf(a1);
          }
          if (enabled === null) fail('用法：affinity switch [<会话key>] <on|off>', json);
          const sw = svc.affinitySetSwitch({ scope, enabled, note: flags.note, actor: flags.actor || 'cli' });
          out({ ok: true, switch: sw }, json);
          return;
        }

        if (sub === 'switches' || sub === undefined) {
          const list = svc.affinitySwitches();
          if (json) out({ ok: true, switches: list }, true);
          else if (list.length === 0) console.log('没有任何开关记录（默认：开）');
          else for (const s of list) console.log(`${s.scope}  ${s.enabled ? '开' : '关'}  ${s.note ?? ''}`);
          return;
        }

        fail(`未知子命令：affinity ${sub}`, json);
      } finally {
        svc.close();
      }
    }

    if (cmd === 'stats') {
      const svc = openSvc();
      try {
        const s = await svc.stats();
        const aff = svc.affinityStats();
        if (json) {
          out({ ok: true, stats: s, affinity: aff }, true);
        } else {
          console.log(`人员：${s.persons}  记忆：${s.memories}`);
          console.log('按种类：', s.byKind);
          console.log('按敏感度：', s.bySensitivity);
          console.log('按状态：', s.byStatus);
          console.log(`好感度：${aff.tracks} 份  分布：`, aff.byBand, ' 开关：', aff.switches);
        }
      } finally {
        svc.close();
      }
      return;
    }

    if (cmd === 'audit') {
      const svc = openSvc();
      try {
        const rows = await svc.audit(flags.limit ? parseInt(flags.limit, 10) : 50);
        if (json) {
          out({ ok: true, audit: rows }, true);
        } else {
          console.log(`最近 ${rows.length} 条审计`);
          for (const r of rows) {
            // audit 表的时间列叫 `at`（不是 created_at）—— 写错会显示 Invalid Date
            console.log(`${new Date(r.at).toLocaleString('zh-CN')} ${r.actor} ${r.action} ${r.target ?? ''}`);
            if (r.detail) console.log('  ', r.detail);
          }
        }
      } finally {
        svc.close();
      }
      return;
    }

    usage();
    fail(`未知命令：${cmd}`, json);
  } catch (err) {
    fail(err.message || String(err), json);
  }
}

// ★ 只有「被直接执行」时才跑 main()。
//   与 run.js 一致：否则任何 `import { migrationResultPayload } from './cli.js'`
//   都会连带执行 CLI 并可能 process.exit，导致测试/工具进程被杀掉。
function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main();
}
