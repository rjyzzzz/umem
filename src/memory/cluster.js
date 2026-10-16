// 印象聚类模块
// 负责把原始印象条目按维度聚合，并按「独立来源人数」加权生成画像结构。
// 聚类策略采用可复现的「维度分组」作为基线：同一维度下的所有印象进入同一簇，
// 由极性分布决定该簇是共识、分歧还是单一来源。

import { DIMENSIONS } from './constants.js';

const DIMENSION_LABELS = {
  personality: '性格特质',
  ability: '能力表现',
  social: '社交方式',
  emotion: '情绪特征',
  values: '价值观/立场',
  habit: '生活习惯',
  relation: '关系感受',
  appearance: '外貌/形象',
};

function labelForDimension(dimension) {
  return DIMENSION_LABELS[dimension] ?? dimension;
}

function countBy(arr, keyFn) {
  const map = new Map();
  for (const item of arr) {
    const key = keyFn(item);
    map.set(key, (map.get(key) || 0) + 1);
  }
  return map;
}

function buildCluster(dimension, members) {
  const peers = [...new Set(members.map(m => m.sourcePeer))];
  const peerCount = peers.length;
  const memberCount = members.length;

  const polarityCounts = countBy(members, m => m.polarity);
  const sortedPolarities = [...polarityCounts.entries()].sort((a, b) => b[1] - a[1]);
  const [majorityPolarity = 'neutral', majorityCount = 0] = sortedPolarities[0] ?? [];
  const consistency = memberCount > 0 ? majorityCount / memberCount : 0;
  const polarity = consistency === 1.0 ? majorityPolarity : 'mixed';

  const confidence = peerCount >= 3 ? 'high' : peerCount === 2 ? 'medium' : 'single';

  // 每个来源最多取一条样本，最多 3 条，以体现来源多样性
  const seenPeers = new Set();
  const samples = [];
  for (const m of members) {
    if (samples.length >= 3) break;
    if (seenPeers.has(m.sourcePeer)) continue;
    seenPeers.add(m.sourcePeer);
    samples.push({
      statement: m.statement,
      evidence: m.evidence,
      sourcePeer: m.sourcePeer,
    });
  }

  return {
    label: labelForDimension(dimension),
    dimension,
    polarity,
    peerCount,
    memberCount,
    peers,
    consistency,
    confidence,
    samples,
  };
}

/**
 * 把印象数组聚合成簇。
 * @param {Array} impressions
 * @param {Object} options
 * @param {number} options.minPeers - 簇的最小独立来源人数，低于此数的簇被过滤
 * @returns {Array} clusters
 */
export function clusterImpressions(impressions, { minPeers = 1 } = {}) {
  if (!Array.isArray(impressions)) return [];

  const byDimension = new Map();
  for (const imp of impressions) {
    const dim = imp.dimension;
    if (!DIMENSIONS.includes(dim)) continue;
    if (!byDimension.has(dim)) byDimension.set(dim, []);
    byDimension.get(dim).push(imp);
  }

  const clusters = [];
  for (const [dimension, members] of byDimension) {
    const cluster = buildCluster(dimension, members);
    if (cluster.peerCount >= minPeers) {
      clusters.push(cluster);
    }
  }

  // 按独立来源人数降序，再按条目数降序
  clusters.sort((a, b) => b.peerCount - a.peerCount || b.memberCount - a.memberCount);
  return clusters;
}

/**
 * 构建完整画像结构。
 * @param {Array} impressions
 * @param {Object} options
 * @param {number} options.minPeers
 * @param {Function} options.now - 可注入时钟
 * @returns {Object} persona
 */
export function buildPersona(impressions, { minPeers = 1, now = () => Date.now() } = {}) {
  const clusters = clusterImpressions(impressions, { minPeers });

  const consensus = clusters.filter(c => c.peerCount >= 3 && c.consistency === 1.0);
  const divergent = clusters.filter(c => c.peerCount >= 2 && c.consistency < 1.0);
  const singles = clusters.filter(c => c.peerCount === 1);

  const allPeers = new Set((impressions ?? []).map(i => i.sourcePeer).filter(Boolean));

  return {
    generatedAt: now(),
    impressionCount: (impressions ?? []).length,
    peerCount: allPeers.size,
    clusters,
    consensus,
    divergent,
    singles,
  };
}
