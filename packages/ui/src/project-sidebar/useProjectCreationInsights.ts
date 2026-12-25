/**
 * 创建项目 Tier 2 的两个小 owner（把 ProjectEditor 的行数留给表单本身）：
 *
 * - `useCreateProjectInsights`：防抖读 Host 只读画像并投影成展示模型；
 * - `useProjectIndexOnCreate`：本地创建后的「启用代码索引」勾选与保存后触发。
 *
 * 两者都不持有项目/会话事实：画像是只读提示，索引开关仍归 contextService 与全局索引页。
 */
import { useCallback, useMemo, useState } from "react";
import type { IProjectService, VirtualProject } from "@/project-sidebar/contract.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { buildProjectInsightsView, type ProjectInsightsView } from "./projectInspectInsights.js";
import { useProjectRootsInspection } from "./useProjectRootsInspection.js";

export function useCreateProjectInsights(options: {
  service: Pick<IProjectService, "inspectProjectRoots">;
  hostId?: string;
  roots: readonly string[];
  enabled: boolean;
}): ProjectInsightsView | null {
  const { insights } = useProjectRootsInspection(options);
  return useMemo(() => buildProjectInsightsView(insights), [insights]);
}

export function useProjectIndexOnCreate(options: { enabled: boolean }): {
  checked: boolean;
  setChecked(value: boolean): void;
  /** 保存成功后调用：fire-and-forget，失败只记日志，不影响关闭与导航。 */
  requestEnable(created: VirtualProject): void;
} {
  const [checked, setChecked] = useState(false);
  const contextService = useOptionalServices()?.contextService;
  const enabled = options.enabled;
  const requestEnable = useCallback(
    (created: VirtualProject) => {
      if (!checked || !enabled) return;
      const root = created.roots.find((item) => item.isPrimary)?.rootPath ?? created.roots[0]?.rootPath;
      const enableIndex = contextService?.enableIndex;
      if (!root || typeof enableIndex !== "function" || !contextService) return;
      void enableIndex.call(contextService, root).catch((cause: unknown) => {
        logger.warn("[ProjectEditor] 创建后启用代码索引失败", {
          root,
          error: cause instanceof Error ? cause.message : String(cause),
        });
      });
    },
    [checked, contextService, enabled],
  );
  return { checked, setChecked, requestEnable };
}
