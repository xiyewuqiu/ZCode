/**
 * 创建项目弹窗仓库画像的展示规则（纯函数）。
 *
 * 只钉三件事：语言取前 3 并给可读名、截断/大仓库要提示启用索引、画像缺失就整行不显示。
 * 渲染接线不在这里伪装（弹窗走人工/E2E 验证）。
 */
import { describe, expect, it } from "vitest";
import type { InspectProjectRootsResult } from "@/project-sidebar/contract.js";
import {
  LARGE_REPOSITORY_FILE_THRESHOLD,
  buildProjectInsightsView,
  formatLanguageLabel,
  shouldRecommendCodeIndex,
} from "@/project-sidebar/projectInspectInsights.js";

function makeResult(
  patch: Partial<InspectProjectRootsResult> = {},
): InspectProjectRootsResult {
  return {
    languages: [
      { id: "typescript", files: 120 },
      { id: "tsx", files: 40 },
      { id: "csharp", files: 10 },
      { id: "python", files: 3 },
    ],
    fileCount: 200,
    truncated: false,
    git: { isRepo: true, branch: "main" },
    packageManagers: ["pnpm", "npm"],
    ...patch,
  };
}

describe("projectInspectInsights", () => {
  it("语言按文件数降序取前 3，其余用 moreLanguageCount 说明", () => {
    const view = buildProjectInsightsView(makeResult());
    expect(view?.languages.map((language) => language.label)).toEqual([
      "TypeScript",
      "TSX",
      "C#",
    ]);
    expect(view?.moreLanguageCount).toBe(1);
    expect(view?.fileCount).toBe(200);
    expect(view?.gitBranch).toBe("main");
    expect(view?.packageManager).toBe("pnpm");
    expect(view?.truncated).toBe(false);
    expect(view?.recommendIndex).toBe(false);
  });

  it("截断或达到 1 万文件时建议启用索引", () => {
    expect(shouldRecommendCodeIndex(makeResult({ truncated: true }))).toBe(true);
    expect(
      shouldRecommendCodeIndex(
        makeResult({ fileCount: LARGE_REPOSITORY_FILE_THRESHOLD, truncated: false }),
      ),
    ).toBe(true);
    expect(shouldRecommendCodeIndex(makeResult({ fileCount: 9_999 }))).toBe(false);
    expect(buildProjectInsightsView(makeResult({ truncated: true }))?.recommendIndex).toBe(true);
  });

  it("画像缺失、非 Git 仓库、空仓库都不显示误导信息", () => {
    expect(buildProjectInsightsView(null)).toBeNull();
    expect(buildProjectInsightsView(undefined)).toBeNull();
    // 不是仓库：git 对象存在但没有分支，展示层不显示分支。
    expect(
      buildProjectInsightsView(makeResult({ git: { isRepo: false } }))?.gitBranch,
    ).toBeNull();
    // 完全空的项目：没有任何可展示事实，整行留白。
    expect(
      buildProjectInsightsView({
        languages: [],
        fileCount: 0,
        truncated: false,
        git: null,
        packageManagers: [],
      }),
    ).toBeNull();
  });

  it("未知语言 id 原样显示，不引入第二份语言注册表", () => {
    expect(formatLanguageLabel("typescript")).toBe("TypeScript");
    expect(formatLanguageLabel("zig")).toBe("zig");
    const view = buildProjectInsightsView(
      makeResult({ languages: [{ id: "zig", files: 1 }], fileCount: 1 }),
    );
    expect(view?.languages).toEqual([{ id: "zig", label: "zig", files: 1 }]);
  });
});
