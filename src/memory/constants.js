// 受控词表：印象维度、极性、自发性、上下文与状态。
// 这些数组冻结后作为全模块的唯一合法取值来源，防止运行时被意外修改。

export const DIMENSIONS = Object.freeze([
  'personality', // 性格特质
  'ability',     // 能力/学业/工作
  'social',      // 社交方式
  'emotion',     // 情绪特征
  'values',      // 价值观/立场
  'habit',       // 生活习惯
  'relation',    // 与你的关系感受
  'appearance',  // 外貌/形象（敏感，报告里聚合展示）
]);

export const POLARITIES = Object.freeze(['positive', 'negative', 'neutral', 'mixed']);
export const SPONTANEITY = Object.freeze(['spontaneous', 'elicited', 'unknown']);
export const CONTEXTS = Object.freeze(['private_chat', 'group', 'user_reported']);
export const STATUS = Object.freeze(['active', 'archived', 'deleted']);
