/**
 * 创建项目弹窗的仓库画像展示模型（纯函数）。
 *
 * 只做「Host 返回的原始画像 → 一行紧凑展示」的投影：取前 N 种语言、给语言可读名、
 * 判断要不要提示启用索引。所有 i18n 文案留在组件里，这里只产出稳定的数据形状，
 * 这样规则能在单测里钉死，不需要渲染 React。
 */
import type { InspectProjectRootsResult } from "@/project-sidebar/contract.js";

/** 与静态提示「大型仓库（> 1 万文件）建议启用索引」一致的门槛。 */
export const LARGE_REPOSITORY_FILE_THRESHOLD = 10_000;

export interface ProjectInsightLanguageView {
  /** 索引语言 id。 */
  id: string;
  /** 展示名（TypeScript / C# / C++ …）。 */
  label: string;
  files: number;
}

export interface ProjectInsightsView {
  /** 文件数降序的前 N 种语言。 */
  languages: ProjectInsightLanguageView[];
  /** 前 N 种之外还剩多少种语言（用于「等 N 种」）。 */
  moreLanguageCount: number;
  fileCount: number;
  truncated: boolean;
  /** 只在该仓库确实在某个分支上时有值。 */
  gitBranch: string | null;
  /** 只取第一个（探测表已按具体度排序）。 */
  packageManager: string | null;
  /** 是否命中「建议启用索引」的判断：截断或文件数达门槛。 */
  recommendIndex: boolean;
}

/**
 * 语言 id → 展示名。
 *
 * 只覆盖索引语言闭集（`packages/context-engine` 的 `ContextLanguage`）；未知 id 原样返回，
 * 避免这里成为第二份语言注册表。
 */
const LANGUAGE_LABELS: Readonly<Record<string, string>> = {
  typescript: "TypeScript",
  tsx: "TSX",
  javascript: "JavaScript",
  python: "Python",
  go: "Go",
  rust: "Rust",
  dart: "Dart",
  java: "Java",
  kotlin: "Kotlin",
  swift: "Swift",
  c: "C",
  cpp: "C++",
  csharp: "C#",
  php: "PHP",
  ruby: "Ruby",
  bash: "Shell",
  scala: "Scala",
  lua: "Lua",
};

export function formatLanguageLabel(id: string): string {
  return LANGUAGE_LABELS[id] ?? id;
}

/**
 * 是否建议启用索引。
 *
 * 画像自身有 5,000 文件上限，所以「截断」比数字更能说明「至少还有更多」：
 * 截断或达到 1 万门槛都算命中。这里只给提示，绝不自动启用。
 */
export function shouldRecommendCodeIndex(result: InspectProjectRootsResult): boolean {
  return result.truncated || result.fileCount >= LARGE_REPOSITORY_FILE_THRESHOLD;
}

/** 组装展示模型；画像缺失（旧对端/读取失败）或没有任何可展示信息时返回 null。 */
export function buildProjectInsightsView(
  result: InspectProjectRootsResult | null | undefined,
  options: { limit?: number } = {},
): ProjectInsightsView | null {
  if (!result) return null;
  const limit = Math.max(1, Math.floor(options.limit ?? 3));
  // Host 已排序，这里再排一次是为了不依赖对端实现（旧/新 Host 混跑时形状一致）。
  const sorted = [...result.languages].sort(
    (left, right) => right.files - left.files || left.id.localeCompare(right.id),
  );
  const languages = sorted.slice(0, limit).map((language) => ({
    id: language.id,
    label: formatLanguageLabel(language.id),
    files: language.files,
  }));
  const gitBranch = result.git?.isRepo ? (result.git.branch?.trim() || null) : null;
  const packageManager = result.packageManagers.find((manager) => manager.trim().length > 0) ?? null;
  if (languages.length === 0 && result.fileCount === 0 && !gitBranch && !packageManager) {
    return null;
  }
  return {
    languages,
    moreLanguageCount: Math.max(0, sorted.length - languages.length),
    fileCount: result.fileCount,
    truncated: result.truncated,
    gitBranch,
    packageManager,
    recommendIndex: shouldRecommendCodeIndex(result),
  };
}
