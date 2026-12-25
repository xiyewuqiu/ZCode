/**
 * 项目服务的只读检查能力契约（创建项目 Tier 2，见
 * `docs/specs/project-creation-repo-insights.md`）。
 *
 * 为什么单独一个文件：`IProjectService` 已经贴着契约公开方法上限（12），而仓库画像是一组
 * 纯只读、零副作用、可整体缺席（旧对端返回 null）的能力。单独成接口后：
 * - 主契约用 `extends` 组合，调用方仍只看到一个 `IProjectService`，不新增服务频道；
 * - 画像相关类型集中在这里，`contract.ts` 保持「项目/任务写路径」的语义。
 */
export interface InspectProjectRootsInput {
  hostId?: string;
  roots: string[];
}

export interface InspectProjectRootsLanguage {
  /** 索引语言 id（`typescript`/`python`…）；纯文本文件不计入。 */
  id: string;
  files: number;
}

export interface InspectProjectRootsGit {
  isRepo: boolean;
  branch?: string;
}

/**
 * 有界、零副作用的仓库画像：只读目录与根级清单，不建索引、不打开 SQLite、不调用模型。
 * 旧对端没有该能力时服务返回 `null`，UI 只隐藏画像。
 */
export interface InspectProjectRootsResult {
  languages: InspectProjectRootsLanguage[];
  /** 可索引文件总数（AST 语言 + 纯文本）。 */
  fileCount: number;
  /** 达到文件或时间上限后提前停止。 */
  truncated: boolean;
  /** roots 为空时为 null；有 root 但不是仓库时为 `{ isRepo: false }`。 */
  git: InspectProjectRootsGit | null;
  packageManagers: string[];
}

export interface ProjectInspectionContract {
  /**
   * 创建项目的只读仓库画像：有界扫描（文件/时间上限）语言、文件数、Git、包管理器。
   * 不建索引、不写设置/开关、不启动 Agent；旧对端不支持时返回 `null`。
   */
  inspectProjectRoots(input: InspectProjectRootsInput): Promise<InspectProjectRootsResult | null>;
}
