/**
 * 工作区索引状态胶囊（输入框底部状态条）—— **只读**状态。
 *
 * v3 契约（docs/specs/code-index-v3.md §2）：
 * - 胶囊不再触发 refresh，也不再为了读状态去调 `getStatus`：后者首次读取会开始建库，
 *   「打开工作区就在后台索引」必须消失。读面只走 `listIndexStatuses`（服务端保证零副作用）。
 * - 点击胶囊只做导航：把设置页切到 `contextEngine` 分区（唯一的索引管理入口）。
 * - 12s 低频轮询 + 窗口重新聚焦/恢复可见时补读；workspacePath 变化时重新订阅并丢弃旧快照。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DatabaseIcon, RefreshCwIcon } from "lucide-react";
import type { ContextStatusSnapshot } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";
import { logger } from "@/logger.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";

/** 轮询下限 5s；12s 足以覆盖索引进度变化，又避免 composer 常驻造成额外压力。 */
const INDEX_STATUS_POLL_INTERVAL_MS = 12_000;

interface StatusDisposable {
  dispose(): void;
}

export function WorkspaceIndexStatusCapsule({ workspacePath }: { workspacePath: string }) {
  const services = useOptionalServices();
  const service = services?.contextService ?? null;
  const tabStoreApi = useTabStoreApi();
  const { intl, locale } = useZCodeIntl();
  const [snapshot, setSnapshot] = useState<ContextStatusSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const requestSequenceRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const numberFormatter = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const normalizedWorkspacePath = workspacePath.trim();
  // 旧 Host 没有零副作用读面时宁可不显示胶囊，也不退回会触发建库的 getStatus。
  const canReadStatus = typeof service?.listIndexStatuses === "function";

  useEffect(() => {
    if (!normalizedWorkspacePath || !service || !canReadStatus) {
      setSnapshot(null);
      setLoading(false);
      return;
    }
    let disposed = false;
    let subscription: StatusDisposable | null = null;
    setLoading(true);

    const readStatus = async () => {
      const sequence = ++requestSequenceRef.current;
      try {
        const next = await service.listIndexStatuses!([normalizedWorkspacePath]);
        // 同一胶囊的并发请求只允许最新一次提交，避免旧 workspace/旧读取覆盖新状态。
        if (!disposed && sequence === requestSequenceRef.current && mountedRef.current) {
          setSnapshot(next[0] ?? null);
          setLoading(false);
        }
      } catch (cause) {
        logger.debug("[workspace-index] 读取索引状态失败", {
          workspacePath: normalizedWorkspacePath,
          error: cause instanceof Error ? cause.message : String(cause),
        });
        if (mountedRef.current) setLoading(false);
      }
    };

    // 先订阅再首读：Host 在读取期间发布的变更不能被丢失。
    try {
      subscription =
        service.onDidChangeStatus?.((next: ContextStatusSnapshot) => {
          if (disposed || next.workspacePath !== normalizedWorkspacePath) return;
          if (mountedRef.current) setSnapshot(next);
        }) ?? null;
    } catch (cause) {
      logger.debug("[workspace-index] 订阅索引状态失败", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
    void readStatus();

    const interval = window.setInterval(() => {
      void readStatus();
    }, INDEX_STATUS_POLL_INTERVAL_MS);
    const handleWindowFocus = () => void readStatus();
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") void readStatus();
    };
    window.addEventListener("focus", handleWindowFocus);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      disposed = true;
      window.clearInterval(interval);
      window.removeEventListener("focus", handleWindowFocus);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      subscription?.dispose();
    };
  }, [normalizedWorkspacePath, service, canReadStatus]);

  const handleOpenSettings = useCallback(() => {
    // 唯一管理入口是设置页的 contextEngine 分区：写入一次性意图后打开设置 tab。
    setPendingSettingsSection("contextEngine");
    tabStoreApi.getState().openSettingsTab();
  }, [tabStoreApi]);

  if (!normalizedWorkspacePath || !service || !canReadStatus) return null;

  const ready = snapshot?.ready === true;
  const indexing = snapshot?.indexing === true;
  // 索引默认关闭（v3 M4）：未启用时即便磁盘上还有旧计数也不能显示「就绪」，
  // 否则用户会以为索引仍在持续更新。旧 Host 缺省 indexEnabled 时按已启用兼容。
  const indexEnabled = snapshot?.indexEnabled !== false;
  const busy = (loading && !snapshot) || indexing;
  const statusLabel = !indexEnabled
    ? intl.formatMessage({ id: "status.index.disabled" })
    : (loading && !snapshot) || indexing
      ? intl.formatMessage({ id: "status.index.indexing" })
      : ready
        ? intl.formatMessage(
            { id: "status.index.readySummary" },
            { count: numberFormatter.format(snapshot?.symbolCount ?? 0) },
          )
        : intl.formatMessage({ id: "status.index.unavailable" });
  const lastIndexedAt = snapshot?.lastIndexedAt ?? null;
  const tooltipTitle = [
    intl.formatMessage(
      { id: "status.index.files" },
      { count: numberFormatter.format(snapshot?.fileCount ?? 0) },
    ),
    intl.formatMessage(
      { id: "status.index.symbols" },
      { count: numberFormatter.format(snapshot?.symbolCount ?? 0) },
    ),
    ...(snapshot?.chunkCount !== undefined
      ? [
          intl.formatMessage(
            { id: "status.index.chunks" },
            { count: numberFormatter.format(snapshot.chunkCount) },
          ),
        ]
      : []),
    ...(snapshot?.edgeCount !== undefined
      ? [
          intl.formatMessage(
            { id: "status.index.edges" },
            { count: numberFormatter.format(snapshot.edgeCount) },
          ),
        ]
      : []),
    ...(snapshot?.cochangeEdgeCount
      ? [
          intl.formatMessage(
            { id: "status.index.cochange" },
            { count: numberFormatter.format(snapshot.cochangeEdgeCount) },
          ),
        ]
      : []),
    ...(snapshot?.vectorEnabled || (snapshot?.vectorCount ?? 0) > 0
      ? [
          intl.formatMessage(
            { id: "status.index.vectors" },
            { count: numberFormatter.format(snapshot?.vectorCount ?? 0) },
          ),
        ]
      : []),
    ...(snapshot?.fileVectorCount
      ? [
          intl.formatMessage(
            { id: "status.index.fileVectors" },
            { count: numberFormatter.format(snapshot.fileVectorCount) },
          ),
        ]
      : []),
    ...(snapshot?.fileSummaryCount
      ? [
          intl.formatMessage(
            { id: "status.index.fileSummaries" },
            { count: numberFormatter.format(snapshot.fileSummaryCount) },
          ),
        ]
      : []),
    ...(snapshot?.rerankEnabled ? [intl.formatMessage({ id: "status.index.rerankActive" })] : []),
    ...(snapshot?.watching ? [intl.formatMessage({ id: "status.index.watching" })] : []),
    lastIndexedAt
      ? intl.formatMessage(
          { id: "status.index.lastIndexed" },
          {
            time: new Date(lastIndexedAt).toLocaleString(locale, {
              month: "short",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            }),
          },
        )
      : intl.formatMessage({ id: "status.index.neverIndexed" }),
    // 从「点击刷新索引」改为「点击打开管理页」：胶囊不再改数据，只导航。
    intl.formatMessage({ id: "status.index.openSettingsHint" }),
  ].join("\n");

  return (
    <ControlHintTooltip title={tooltipTitle} collisionPadding={12} triggerClassName="shrink">
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-status-capsule="workspace-index"
        data-testid="workspace-index-status-capsule"
        data-index-enabled={indexEnabled ? "true" : "false"}
        aria-label={tooltipTitle}
        onClick={handleOpenSettings}
        className="relative grid h-8 min-w-min max-w-64 shrink grid-cols-[auto_minmax(0,1fr)] gap-1.5 rounded-full border-[0.5px] border-input-border bg-input bg-clip-border pl-2 pr-2.5 text-ui-base shadow-(--shadow-composer-soft)"
      >
        <span className="flex h-4 w-4 shrink-0 items-center justify-center">
          {busy ? (
            <RefreshCwIcon className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <DatabaseIcon className="size-4" aria-hidden="true" />
          )}
        </span>
        <span data-capsule-label className="min-w-0 truncate text-ui-base">
          {statusLabel}
        </span>
      </Button>
    </ControlHintTooltip>
  );
}
