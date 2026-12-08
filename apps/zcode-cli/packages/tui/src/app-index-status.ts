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
 * 启动不等待索引：挂载后先发一次 `refresh`（火并忘，实际后台扫描由引擎负责），
 * 之后低频 `getStatus` 轮询。能力缺席或读取失败时不显示底栏状态，也不阻塞输入。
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
        const next = await service.getStatus(workspacePath);
        if (!cancelled) setStatus(next);
      } catch {
        // 状态是可选装饰；读取失败不应打断输入或弹出错误。
      }
    };
    void service.refresh(workspacePath).catch(() => undefined);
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
  if (status.indexing) return zh ? "索引：构建中" : "index: indexing";
  if (!status.ready) return undefined;
  return zh
    ? `索引：就绪 · ${status.symbolCount} 个符号`
    : `index: ready · ${status.symbolCount} symbols`;
}
