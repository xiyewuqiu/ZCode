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
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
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

// 本机保存会规范化 Windows 分隔符。只比较目录，不用控制端的系统信息折叠 POSIX 文件名。
function localRootKey(path: string) {
  const local = /^(?:[A-Za-z]:[\\/]|[\\/]{2})/u.test(path) ? path.replace(/\\/gu, "/") : path;
  return local.replace(/\/+$/u, "") || "/";
}

export function useProjectIndexOnCreate(primaryRoot: string | undefined, service: IProjectService) {
  const base = useRemoteWorkspaceSessionStore((state) => state.baseServices);
  const contextService = base?.contextService;
  const target = useMemo(() => {
    // Web 远控目录桥只代理项目，不能把本机目录交给 Source 的索引服务。保存和启用必须同属本机。
    if (
      !primaryRoot?.trim() ||
      !base ||
      base.windowProjectDirectory ||
      base.projectService !== service ||
      typeof contextService?.enableIndex !== "function"
    ) return null;
    return { base, contextService, primaryRoot };
  }, [base, contextService, primaryRoot, service]);
  // 授权只属于这一次选择。切换主目录、设备或服务后即使切回来，也不能复活原勾选。
  const [selection, setSelection] = useState<typeof target>(null);
  const checked = target !== null && selection === target;
  const setChecked = useCallback((value: boolean) => setSelection(value ? target : null), [target]);
  const requestEnable = useCallback(
    async (created: VirtualProject) => {
      if (!checked || !target || (created.hostId ?? "local") !== "local") return;
      const root = created.roots.find((item) => item.isPrimary)?.rootPath ?? created.roots[0]?.rootPath;
      if (!root?.trim() || localRootKey(root) !== localRootKey(target.primaryRoot)) {
        logger.warn("[ProjectEditor] 保存的主目录与授权目录不符，跳过创建后启用代码索引");
        return;
      }
      try {
        // 保存闭包可能跨过 Host 重连。不能向已摘下的代理发命令，也不能改投新代理。
        const current = useRemoteWorkspaceSessionStore.getState().baseServices;
        if (
          !current ||
          current !== target.base ||
          current.contextService !== target.contextService ||
          current.projectService !== service ||
          current.windowProjectDirectory
        ) {
          logger.warn("[ProjectEditor] 本机服务已换代，跳过创建后启用代码索引");
          return;
        }
        // 旧对端可能根本没有方法，代理也可能同步抛错；均不能让已成功的创建变成保存失败。
        if (typeof current.contextService.enableIndex !== "function") {
          logger.warn("[ProjectEditor] 本机服务不支持创建后启用代码索引");
          return;
        }
        await current.contextService.enableIndex(root);
      } catch (cause) {
        logger.warn("[ProjectEditor] 创建后启用代码索引失败", {
          error: cause instanceof Error ? cause.message : String(cause),
        });
      }
    },
    [checked, service, target],
  );
  return { available: target !== null, checked, setChecked, requestEnable };
}
