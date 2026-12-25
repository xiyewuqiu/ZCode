/**
 * 创建项目弹窗的仓库画像读取（只读、防抖、可失效）。
 *
 * 规则（`docs/specs/project-creation-repo-insights.md`）：
 * - roots 变化后 300ms 才发一次请求，输入过程中不刷 RPC；
 * - 请求按序号失效：目录增删、设备切换、关闭弹窗后迟到的结果一律丢弃；
 * - 画像缺失（旧对端返回 null / 读取失败）只表现为 `insights = null`，UI 隐藏画像，不报错。
 */
import { useEffect, useRef, useState } from "react";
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
  // 用内容键做依赖：父组件每次渲染重建 roots 数组时不重复请求。
  const rootsKey = JSON.stringify(roots);
  const rootsRef = useRef(roots);
  rootsRef.current = roots;
  const [insights, setInsights] = useState<InspectProjectRootsResult | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    const seq = ++seqRef.current;
    // 嵌入式壳层/测试 double 可能没有该能力：直接当「不支持」，不抛错。
    if (!enabled || rootsRef.current.length === 0 || typeof service.inspectProjectRoots !== "function") {
      setInsights(null);
      return undefined;
    }
    const timer = setTimeout(() => {
      const currentRoots = rootsRef.current;
      if (seq !== seqRef.current || currentRoots.length === 0) return;
      void service
        .inspectProjectRoots({
          ...(hostId ? { hostId } : {}),
          roots: [...currentRoots],
        })
        .then((result) => {
          if (seq !== seqRef.current) return;
          setInsights(result);
        })
        .catch((cause: unknown) => {
          if (seq !== seqRef.current) return;
          // 画像只是提示：失败就少显示一行，不能把创建流程变成错误页。
          logger.debug("[ProjectEditor] 仓库画像读取失败", {
            error: cause instanceof Error ? cause.message : String(cause),
          });
          setInsights(null);
        });
    }, PROJECT_ROOTS_INSPECTION_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
    // roots 用内容键（rootsKey）触发，实际值从 ref 读，避免数组身份抖动导致重复请求。
  }, [service, hostId, enabled, rootsKey]);

  return { insights };
}
