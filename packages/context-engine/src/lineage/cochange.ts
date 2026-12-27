import type { StoredLineageCommit } from "./types.js";

/**
 * Git 历史共变边（Co-change Graph）：
 *
 * 从已入库的 `lineage_commits` 提取跨文件隐式耦合关系：
 * - 自动过滤超大提交（如全仓格式化、批量迁移 `> 24` 文件），防止虚假强连通；
 * - 随时间指数衰减（90 天半衰尺度）并按提交触及文件数归一化，让专注的双文件联动（如前端 API ↔ 后端路由）权重最高；
 * - 仅用于召回扩展与加权，不改变任何 AST 事实边的准确性。
 */

const MIN_FILES_FOR_COCHANGE = 2;
const MAX_FILES_FOR_COCHANGE = 24;
const HALF_LIFE_DAYS = 90;
const MS_PER_DAY = 86_400_000;
const MIN_SINGLE_COMMIT_WEIGHT = 0.65;
const MAX_COCHANGE_EDGES = 2_500;

export interface CochangeEdgeRecord {
  fileA: string;
  fileB: string;
  weight: number;
  commitCount: number;
  lastAuthoredAt: number;
}

export function buildCochangeEdges(
  commits: readonly StoredLineageCommit[],
  nowMs = Date.now(),
): CochangeEdgeRecord[] {
  const pairMap = new Map<string, CochangeEdgeRecord>();

  for (const commit of commits) {
    const uniqueFiles = [...new Set(commit.files.map((f) => f.trim()).filter(Boolean))].sort();
    // 关键文件在摘要阶段已裁到 8 个，不能据此把几十个文件的迁移当作小范围联动。
    const fileCount = Math.max(uniqueFiles.length, commit.fileCount ?? 0);
    if (uniqueFiles.length < MIN_FILES_FOR_COCHANGE || fileCount > MAX_FILES_FOR_COCHANGE) {
      continue;
    }

    const sizeWeight = 1 / Math.sqrt(fileCount - 1);
    const ageDays = Math.max(0, (nowMs - commit.authoredAt) / MS_PER_DAY);
    const recencyWeight = Math.exp(-ageDays / HALF_LIFE_DAYS);
    const pairDelta = sizeWeight * (0.35 + 0.65 * recencyWeight);

    for (let i = 0; i < uniqueFiles.length; i += 1) {
      const a = uniqueFiles[i]!;
      for (let j = i + 1; j < uniqueFiles.length; j += 1) {
        const b = uniqueFiles[j]!;
        const key = `${a}\0${b}`;
        const existing = pairMap.get(key);
        if (existing) {
          existing.weight += pairDelta;
          existing.commitCount += 1;
          if (commit.authoredAt > existing.lastAuthoredAt) {
            existing.lastAuthoredAt = commit.authoredAt;
          }
        } else {
          pairMap.set(key, {
            fileA: a,
            fileB: b,
            weight: pairDelta,
            commitCount: 1,
            lastAuthoredAt: commit.authoredAt,
          });
        }
      }
    }
  }

  return [...pairMap.values()]
    .filter((edge) => edge.commitCount >= 2 || edge.weight >= MIN_SINGLE_COMMIT_WEIGHT)
    .sort((a, b) => b.weight - a.weight || b.commitCount - a.commitCount)
    .slice(0, MAX_COCHANGE_EDGES)
    .map((edge) => ({
      ...edge,
      weight: Number(edge.weight.toFixed(4)),
    }));
}
