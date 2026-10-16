// index.js
// 统一记忆库对外门面。
//
// 设计要点：把各群聊/私聊的记忆合并成一个库，并按「人的权限 × 内容敏感度」分级访问。
// 安全边界在 acl.js —— `as`（以谁的身份查询）必须由调用方服务端注入，
// 绝不能让 AI 或 QQ 用户自己填。

export { UnifiedMemory } from './service.js';
export { Store } from './store.js';
export { startServer } from './server.js';
export { migrateFromSocialV2 } from './migrate.js';

export {
  SENSITIVITY,
  SENSITIVITY_NAMES,
  KINDS,
  ROLES,
  ROLE_DEFAULT_LEVEL,
  STATUS,
  ORIGIN_KINDS,
  MAX_LEVEL,
  clampSensitivity,
  levelName,
  defaultSensitivity,
  defaultLevelForRole,
} from './constants.js';

export {
  resolvePerson,
  canRead,
  filterReadable,
  redactMemory,
} from './acl.js';

export {
  AFFINITY_MIN,
  AFFINITY_MAX,
  AFFINITY_DEFAULT,
  AFFINITY_CAP_MEMBER,
  AFFINITY_CAP_OWNER,
  AFFINITY_MAX_DELTA,
  AFFINITY_DAILY_CAP,
  AFFINITY_BANDS,
  AFFINITY_SOURCES,
  AFFINITY_SCOPE_GLOBAL,
  capForRole,
  clampAffinity,
  affinityBand,
  clampDelta,
  decideAffinityChange,
  describeAffinity,
  affinityScopeFor,
  resolveAffinityEnabled,
} from './affinity.js';
