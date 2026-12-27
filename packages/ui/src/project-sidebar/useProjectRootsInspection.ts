/**
 * 创建项目弹窗的仓库画像读取（只读、防抖、可失效）。
 *
 * 规则（`docs/specs/project-creation-repo-insights.md`）：
 * - roots 变化后 300ms 才发一次请求，输入过程中不刷 RPC；
 * - 请求按服务、设备和有序目录快照失效：切换目标即隐藏旧画像，关闭弹窗后丢弃迟到结果；
 * - 画像缺失（旧对端返回 null / 读取失败）只表现为 `insights = null`，UI 隐藏画像，不报错。
 */
import { useEffect, useMemo, useState } from "react";
import type { IProjectService, InspectProjectRootsResult } from "@/project-sidebar/contract.js";
import { logger } from "@/logger.js";

/** 与需求一致的防抖窗口：用户连续选择多个文件夹只触发一次扫描。 */
export const PROJECT_ROOTS_INSPECTION_DEBOUNCE_MS = 300;

export function useProjectRootsInspection(options: {
  service: Pick<IProjectService, "inspectProjectRoots">;
  hostId?: string;
  roots: readonly string[];
  /** 非创建模式、正在浏览目录等场景直接关掉，避免无意义 RPC。 */
  enabled: boolean;
}): { insights: InspectProjectRootsResult | null } {
  const { service, hostId, roots, enabled } = options;
  // 防抖期间不能从可变 ref 拼出「旧 Host + 新目录」。用有序内容创建一次请求快照，
  // 同内容重渲染不重扫；A → B → A 也必须等待新一代 A 的结果。
  const rootsKey = enabled && roots.length ? JSON.stringify(roots) : null;
  const request = useMemo(() => {
    if (!rootsKey || typeof service.inspectProjectRoots !== "function") return null;
    return { service, hostId, roots: JSON.parse(rootsKey) as string[] };
  }, [service, hostId, rootsKey]);
  const [result, setResult] = useState<{
    request: NonNullable<typeof request>;
    insights: InspectProjectRootsResult | null;
  }>();

  useEffect(() => {
    if (!request) return;
    let disposed = false;
    const inspect = async () => {
      try {
        const insights = await request.service.inspectProjectRoots({
          ...(request.hostId ? { hostId: request.hostId } : {}),
          roots: request.roots,
        });
        if (!disposed) setResult({ request, insights });
      } catch (cause) {
        if (disposed) return;
        // 画像只是提示：旧代理同步抛错或读失败都不能阻断创建。
        logger.debug("[ProjectEditor] 仓库画像读取失败", {
          error: cause instanceof Error ? cause.message : String(cause),
        });
      }
    };
    const timer = setTimeout(() => void inspect(), PROJECT_ROOTS_INSPECTION_DEBOUNCE_MS);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [request]);

  return { insights: result?.request === request ? result.insights : null };
}
