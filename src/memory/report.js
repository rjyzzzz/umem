// 将 buildPersona 生成的画像结构渲染为 Markdown 报告。
// 报告仅供人类阅读，关键数字（来源人数、证据原文）必须和结构化数据一致。

export function renderReport(persona) {
  const data = persona || {};
  const {
    generatedAt = Date.now(),
    impressionCount = 0,
    peerCount = 0,
    clusters = [],
    consensus = [],
    divergent = [],
    singles = [],
  } = data;

  const lines = [];
  lines.push('# 他人印象报告');
  lines.push('');
  lines.push(`生成时间：${new Date(generatedAt).toISOString()}`);
  lines.push(`印象条目：${impressionCount} 条`);
  lines.push(`独立来源：${peerCount} 人`);
  lines.push(`聚类数量：${clusters.length} 个`);
  lines.push('');

  const renderSection = (title, items, emptyTip) => {
    lines.push(`## ${title}`);
    lines.push('');
    if (!items || items.length === 0) {
      lines.push(emptyTip || '暂无。');
      lines.push('');
      return;
    }
    for (const c of items) {
      lines.push(`### ${c.label || '未命名聚类'}`);
      lines.push(`- 维度：${c.dimension || '-'}`);
      lines.push(`- 极性：${c.polarity || '-'}`);
      lines.push(`- 来源人数：${c.peerCount ?? 0} 人`);
      lines.push(`- 条目数：${c.memberCount ?? 0} 条`);
      lines.push(`- 一致性：${formatPercent(c.consistency)}`);
      lines.push(`- 置信度：${c.confidence || 'single'}`);
      if (Array.isArray(c.peers) && c.peers.length > 0) {
        lines.push(`- 来源：${c.peers.join('、')}`);
      }
      lines.push('');
      lines.push('**证据原文：**');
      const samples = Array.isArray(c.samples) ? c.samples.slice(0, 5) : [];
      for (const s of samples) {
        const evidence = s.evidence || s.statement || '';
        lines.push(`- ${s.sourcePeer || 'unknown'}：${evidence}`);
      }
      if (Array.isArray(c.samples) && c.samples.length > 5) {
        lines.push(`- … 等 ${c.samples.length} 条证据`);
      }
      lines.push('');
    }
  };

  // ★ 兜底渲染：peerCount === 2 且同向的聚类，既不属于共识（要求 ≥3 人）、
  //   也不属于分歧（要求方向冲突）、也不属于单人 —— 若不单独渲染就会被**静默丢弃**。
  //   而「有 2 个人说过同样的话」是重要信号，且正是「按来源人数加权」关心的数据。
  //   这里按对象引用做差集，避免依赖 confidence 字段的具体取值。
  const shown = new Set([
    ...(Array.isArray(consensus) ? consensus : []),
    ...(Array.isArray(divergent) ? divergent : []),
    ...(Array.isArray(singles) ? singles : []),
  ]);
  const others = (Array.isArray(clusters) ? clusters : []).filter((c) => !shown.has(c));

  renderSection('共识（≥3 人、同向）', consensus, '暂无足够多人一致的评价。');
  renderSection('分歧（多人但方向冲突）', divergent, '暂无方向冲突的评价。');
  renderSection('多人一致（2 人）', others, '暂无 2 人一致的观察。');
  renderSection('单人观察', singles, '暂无单人观察。');

  lines.push('---');
  lines.push('*本报告基于已授权来源的印象数据自动生成。*');

  return lines.join('\n');
}

function formatPercent(value) {
  if (typeof value !== 'number' || Number.isNaN(value)) return '-';
  return `${Math.round(value * 100)}%`;
}
