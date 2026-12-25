import type { ContextStatusSnapshot } from "@zcode/shared";
import { useEffect, useState } from "react";
import type { TuiContextService } from "./types.js";

/**
 * 索引状态轮询间隔。契约要求不低于 5s；取 15s 避免为了一条底栏状态频繁读盘。
 */
export const CONTEXT_INDEX_STATUS_POLL_MS = 15_000;

/**
 * 订阅 Context Engine 的只读状态。
 *
 * v3 契约（docs/specs/code-index-v3.md §2）：挂载时**不再** fire-and-forget 一次 `refresh`。
 * 底栏状态只是装饰，启动即触发建库会让「打开 TUI 就在后台扫盘」无法解释；建库由真正的
 * 查询/工具调用决定。这里只保留低频 `getStatus` 轮询与失败静默降级。
 */
export function useContextIndexStatus(
  service: TuiContextService | undefined,
  workspacePath: string | undefined,
): ContextStatusSnapshot | undefined {
  const [status, setStatus] = useState<ContextStatusSnapshot | undefined>();

  useEffect(() => {
    if (!service || !workspacePath) {
      setStatus(undefined);
      return undefined;
    }
    let cancelled = false;
    const read = async (): Promise<void> => {
      try {
        // 优先走 v3 只读批量读面：底栏只是装饰，不能因为它轮询就顺手建库。
        // 旧 Host 没有该方法时才退回 getStatus（此时才可能触发后台索引）。
        const next =
          typeof service.listIndexStatuses === "function"
            ? (await service.listIndexStatuses([workspacePath], { startIndexing: false }))[0]
            : await service.getStatus(workspacePath);
        if (!cancelled) setStatus(next);
      } catch {
        // 状态是可选装饰；读取失败不应打断输入或弹出错误。
      }
    };
    void read();
    const timer = setInterval(() => {
      void read();
    }, CONTEXT_INDEX_STATUS_POLL_MS);
    timer.unref?.();
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [service, workspacePath]);

  return status;
}

/** 底栏一行状态文案；`ready` 前不显示，避免给空仓库凭空加 chrome。 */
export function contextIndexStatusLabel(
  status: ContextStatusSnapshot | undefined,
  locale?: string,
): string | undefined {
  if (!status) return undefined;
  const zh = locale?.toLowerCase().startsWith("zh") ?? false;
  // 索引默认关闭（v3 M4）：未启用时不能显示「就绪」，旧摘要里的计数不代表还在更新。
  if (status.indexEnabled === false) return zh ? "索引：未启用" : "index: off";
  if (status.indexing) return zh ? "索引：构建中" : "index: indexing";
  if (!status.ready) return undefined;
  return zh
    ? `索引：就绪 · ${status.symbolCount} 个符号`
    : `index: ready · ${status.symbolCount} symbols`;
}
