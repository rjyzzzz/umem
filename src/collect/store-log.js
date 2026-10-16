import { appendFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs';

const DEFAULT_RETENTION_DAYS = 30;

/**
 * 追加一条消息记录到 JSONL。
 * 用 appendFileSync 而不是 writeFileSync：避免每次重写整个文件，适合高频追加。
 * JSON.stringify 会把 text 里的换行自动转义，天然满足"一行一条"。
 */
export function appendMessage(filePath, record) {
  const line = JSON.stringify(record) + '\n';
  appendFileSync(filePath, line, 'utf8');
}

/**
 * 读取 JSONL 全部记录。
 * 坏行单独计数并跳过，不抛错：保证长期运行的日志即使偶发损坏也能尽量恢复。
 */
export function readMessages(filePath) {
  if (!existsSync(filePath)) {
    return { records: [], badLines: 0 };
  }

  const content = readFileSync(filePath, 'utf8');
  const lines = content.split('\n');
  const records = [];
  let badLines = 0;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed === '') continue;

    try {
      records.push(JSON.parse(trimmed));
    } catch {
      badLines++;
    }
  }

  return { records, badLines };
}

/**
 * 按保留天数清理旧记录。
 * retentionDays <= 0 表示不清理：方便配置关闭清理。
 * 清理后重写整个文件：JSONL 不支持原地删除，一次性重写比行级操作更可靠。
 */
export function pruneByAge(filePath, retentionDays = DEFAULT_RETENTION_DAYS, nowMs = Date.now()) {
  if (retentionDays <= 0) {
    const { records } = readMessages(filePath);
    return { kept: records.length, removed: 0 };
  }

  const { records } = readMessages(filePath);
  const cutoff = nowMs - retentionDays * 24 * 60 * 60 * 1000;
  const kept = records.filter(r => typeof r.ts === 'number' && r.ts >= cutoff);
  const removed = records.length - kept.length;

  // 即使 kept 为空也写空字符串，确保文件被清空而不是残留旧记录。
  const text = kept.length > 0 ? kept.map(r => JSON.stringify(r)).join('\n') + '\n' : '';
  writeFileSync(filePath, text, 'utf8');

  return { kept: kept.length, removed };
}
