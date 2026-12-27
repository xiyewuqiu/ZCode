import { isContextVectorIndexing, resolveContextIndexState, type ContextStatusSnapshot } from "@zcode/shared";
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
 * 查询/工具调用决定。这里只使用 v3 明确的只读批量状态接口；旧 Host 缺少该接口时不读
 * `getStatus`，因为旧实现可能懒建引擎，宁可暂时不显示装饰状态也不越权打开索引。
 */
export function useContextIndexStatus(
  service: TuiContextService | undefined,
  workspacePath: string | undefined,
): ContextStatusSnapshot | undefined {
  const [result, setResult] = useState<{
    service: TuiContextService;
    workspacePath: string;
    snapshot: ContextStatusSnapshot;
  }>();

  useEffect(() => {
    const listIndexStatuses = service?.listIndexStatuses;
    // 旧 Host 的 getStatus 可能懒建引擎；只读能力缺失或失败时不回退，也不沿用旧的就绪态。
    setResult(undefined);
    if (!service || !workspacePath?.trim() || typeof listIndexStatuses !== "function") return undefined;
    let cancelled = false;
    let reading = false;
    const read = async (): Promise<void> => {
      // 一次只在途一条批读，避免慢响应倒序覆盖；换服务/工作区后的旧响应也不能回填。
      if (cancelled || reading) return;
      reading = true;
      try {
        const snapshots = await listIndexStatuses.call(service, [workspacePath], { startIndexing: false });
        if (cancelled) return;
        const snapshot = snapshots[0];
        setResult(snapshots.length === 1 && snapshot?.workspacePath === workspacePath
          ? { service, workspacePath, snapshot }
          : undefined);
      } catch {
        // 状态是可选装饰；普通读失败留待下轮重试，不能把故障冒充未启用。
        if (!cancelled) setResult(undefined);
      } finally {
        reading = false;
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

  return result && result.service === service && result.workspacePath === workspacePath
    ? result.snapshot
    : undefined;
}

/** 底栏只投影已知状态；冷读零值不代表就绪，也不能推断正在建库。 */
export function contextIndexStatusLabel(
  status: ContextStatusSnapshot | undefined,
  locale?: string,
): string | undefined {
  if (!status) return undefined;
  const zh = locale?.toLowerCase().startsWith("zh") ?? false;
  // 关闭后仍可能保有旧计数；代码构建只认显式状态，缺字段的老 Host 才用 indexing。
  if (status.indexEnabled === false) return zh ? "索引：未启用" : "index: disabled";
  const state = resolveContextIndexState(status);
  if (state === "building") return zh ? "索引：构建中" : "index: indexing";
  if (state === "paused") return zh ? "索引：已暂停" : "index: paused";
  if (state === "error") return zh ? "索引：失败" : "index: error";
  if (!status.ready) return zh ? "索引：未就绪" : "index: not ready";
  const ready = zh
    ? `索引：就绪 · ${status.symbolCount} 个符号`
    : `index: ready · ${status.symbolCount} symbols`;
  return isContextVectorIndexing(status) ? `${ready} · ${zh ? "向量补算中" : "updating vectors"}` : ready;
}
