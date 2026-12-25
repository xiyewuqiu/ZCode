/**
 * 全局索引管理页的唯一数据 owner。
 *
 * 约束（docs/specs/code-index-v3.md §2）：
 * - 页面内只允许一个订阅 + 一个定时器；不允许每行一个 interval。
 * - 读状态只走 `listIndexStatuses`（服务端保证默认零副作用），**绝不**用 `getStatus`：
 *   后者首次读取会触发建库，「打开设置页就开始索引」正是 v3 要消灭的行为。
 * - 工作区枚举只合并 `useTabStore` 的 workspace tab 与 `recentProjects`，不新增持久化。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ContextIndexRootInfo, ContextStatusSnapshot, IPlatformService } from "@zcode/shared";
import { useRecentProjects } from "@/hooks/useSettingService.js";
import { useTabStore, useTabStoreApi } from "@/store/TabStoreProvider.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import type { ContextServicePort } from "./contract.js";
import type { ContextIndexAdminPort } from "./contract.index.js";

/** 有行在构建时的轮询间隔；空闲时拉长到 20s，避免设置页常驻额外读盘。 */
const INDEX_ACTIVE_POLL_MS = 3_000;
const INDEX_IDLE_POLL_MS = 20_000;

export type IndexRowAction =
  | "rebuild"
  | "pause"
  | "resume"
  | "cancel"
  | "delete"
  | "export"
  | "enable"
  | "disable";

export interface IndexWorkspaceTarget {
  /** 传给 Host 的绝对路径（唯一键）。 */
  path: string;
  workspaceIdentity?: string;
  /** 展示名：目录名。 */
  label: string;
  /** 当前窗口是否已打开该工作区（tab 优先于 recent）。 */
  opened: boolean;
}

export interface IndexWorkspaceRowState {
  target: IndexWorkspaceTarget;
  snapshot: ContextStatusSnapshot | null;
  /** 首次读取尚未返回。 */
  loading: boolean;
  /** 正在执行的行内动作。 */
  pending?: IndexRowAction;
  /** 最近一次动作失败原因（只影响该行，不弹全局错误）。 */
  error?: string;
}

export interface IndexOverviewTotals {
  workspaceCount: number;
  /** v3 M4：已启用 / 未启用（默认关闭）的工作区数。 */
  enabledCount: number;
  disabledCount: number;
  fileCount: number;
  chunkCount: number;
  symbolCount: number;
  vectorCount: number;
  buildingCount: number;
  failedCount: number;
  totalBytes: number;
}

export interface IndexExportResult {
  ok: boolean;
  canceled?: boolean;
  /** 落盘路径（桌面/Web 保存成功时）。 */
  path?: string;
  error?: string;
}

export interface UseIndexOverviewResult {
  rows: IndexWorkspaceRowState[];
  totals: IndexOverviewTotals;
  rootInfo: ContextIndexRootInfo | null;
  /** Host 是否实现了 v3 只读批量状态；false 时页面只展示「不支持」而不是回退建库。 */
  supportsList: boolean;
  supportsLifecycle: boolean;
  /** Host 是否实现了「启用/关闭索引」开关；旧 Host 不显示开关，仅展示状态。 */
  supportsIndexToggle: boolean;
  loading: boolean;
  readError?: string;
  rebuild(path: string): Promise<void>;
  pause(path: string): Promise<void>;
  resume(path: string): Promise<void>;
  cancel(path: string): Promise<void>;
  enable(path: string): Promise<void>;
  disable(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  exportDiagnostics(path: string): Promise<IndexExportResult>;
  openWorkspace(path: string, workspaceIdentity?: string): void;
}

function isWindowsRenderer(): boolean {
  if (typeof navigator === "undefined") return false;
  return /windows/i.test(navigator.userAgent);
}

/** 身份/去重键：Windows 大小写不敏感，其它平台保持原样（Linux 路径区分大小写）。 */
function normalizeWorkspaceKey(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/u, "");
  return isWindowsRenderer() ? trimmed.toLowerCase() : trimmed;
}

function workspaceLabelOf(path: string): string {
  const segments = path.trim().split(/[\\/]/u).filter(Boolean);
  return segments[segments.length - 1] ?? path;
}

/** tab 与 recent 合并去重：同一个工作区只出现一次，tab 记录优先（带 identity）。 */
function collectWorkspaceTargets(
  tabs: readonly { kind: string; workspacePath?: string; workspaceIdentity?: string }[],
  recentProjects: readonly string[],
): IndexWorkspaceTarget[] {
  const byKey = new Map<string, IndexWorkspaceTarget>();
  for (const tab of tabs) {
    if (tab.kind !== "workspace" || !tab.workspacePath?.trim()) continue;
    const key = normalizeWorkspaceKey(tab.workspacePath);
    if (byKey.has(key)) continue;
    byKey.set(key, {
      path: tab.workspacePath.trim(),
      ...(tab.workspaceIdentity?.trim() ? { workspaceIdentity: tab.workspaceIdentity.trim() } : {}),
      label: workspaceLabelOf(tab.workspacePath),
      opened: true,
    });
  }
  for (const raw of recentProjects) {
    const path = raw?.trim();
    if (!path) continue;
    const key = normalizeWorkspaceKey(path);
    if (byKey.has(key)) continue;
    byKey.set(key, { path, label: workspaceLabelOf(path), opened: false });
  }
  return [...byKey.values()];
}

export function useIndexOverview(
  contextService: ContextServicePort & ContextIndexAdminPort,
  platform?: IPlatformService | null,
): UseIndexOverviewResult {
  const { intl } = useZCodeIntl();
  const tabStoreApi = useTabStoreApi();
  // 只订阅 tabs 引用：窗口内的 tab 增删才会改变行集合。
  const tabs = useTabStore((state) => state.tabs);
  const { recentProjects } = useRecentProjects();

  // `useRecentProjects` 每次返回 `settings?.recentProjects ?? []`，settings 未就绪时是新的空数组；
  // 直接用引用做依赖会让行集合每帧重建并触发 setRows 循环。用序列化后的内容键锁住真正的变化。
  const recentProjectsSnapshot = JSON.stringify(recentProjects ?? []);
  const targets = useMemo(
    () => collectWorkspaceTargets(tabs, JSON.parse(recentProjectsSnapshot) as string[]),
    [tabs, recentProjectsSnapshot],
  );

  const [rows, setRows] = useState<IndexWorkspaceRowState[]>([]);
  const [rootInfo, setRootInfo] = useState<ContextIndexRootInfo | null>(null);
  const [readError, setReadError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const mountedRef = useRef(true);
  /** 每次读取递增；迟到的旧请求不能覆盖新目标集合。 */
  const readSeqRef = useRef(0);

  const supportsList = typeof contextService.listIndexStatuses === "function";
  const supportsLifecycle =
    typeof contextService.pauseIndexing === "function" &&
    typeof contextService.resumeIndexing === "function" &&
    typeof contextService.cancelIndexing === "function";
  // 开关必须成对存在：只有 enable 没有 disable 时页面会变成单向门，绝不半开门。
  const supportsIndexToggle =
    typeof contextService.enableIndex === "function" &&
    typeof contextService.disableIndex === "function";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const targetsRef = useRef(targets);
  targetsRef.current = targets;

  /** 行集合变化时先落一版占位行，避免列表闪空。 */
  useEffect(() => {
    setRows((previous) => {
      const previousByKey = new Map(
        previous.map((row) => [normalizeWorkspaceKey(row.target.path), row]),
      );
      return targets.map(
        (target) =>
          previousByKey.get(normalizeWorkspaceKey(target.path)) ?? {
            target,
            snapshot: null,
            loading: supportsList,
          },
      );
    });
  }, [targets, supportsList]);

  const readStatuses = useCallback(async (): Promise<boolean> => {
    const currentTargets = targetsRef.current;
    const seq = ++readSeqRef.current;
    if (!supportsList) {
      // 旧 Host 没有只读批量接口：如实标注“不支持”，不偷偷回退到会建库的 getStatus。
      if (mountedRef.current && seq === readSeqRef.current) {
        setLoading(false);
        setReadError(intl.formatMessage({ id: "settings.contextEngine.index.readUnsupported" }));
      }
      return false;
    }
    try {
      const snapshots = await contextService.listIndexStatuses!(
        currentTargets.map((target) => target.path),
      );
      if (!mountedRef.current || seq !== readSeqRef.current) return false;
      const byKey = new Map<string, ContextStatusSnapshot>();
      for (const snapshot of snapshots) {
        byKey.set(normalizeWorkspaceKey(snapshot.workspacePath), snapshot);
      }
      setRows((previous) => {
        const previousByKey = new Map(
          previous.map((row) => [normalizeWorkspaceKey(row.target.path), row]),
        );
        return currentTargets.map((target) => {
          const existing = previousByKey.get(normalizeWorkspaceKey(target.path));
          const snapshot =
            byKey.get(normalizeWorkspaceKey(target.path)) ?? existing?.snapshot ?? null;
          return {
            target,
            snapshot,
            loading: false,
            ...(existing?.pending ? { pending: existing.pending } : {}),
            ...(existing?.error ? { error: existing.error } : {}),
          };
        });
      });
      setLoading(false);
      setReadError(undefined);
      return currentTargets.some((target) => {
        const snapshot = byKey.get(normalizeWorkspaceKey(target.path));
        return snapshot?.indexing === true;
      });
    } catch (cause) {
      if (!mountedRef.current || seq !== readSeqRef.current) return false;
      logger.debug("[context-engine-settings] 读取工作区索引状态失败", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
      setLoading(false);
      setReadError(intl.formatMessage({ id: "settings.contextEngine.index.readFailed" }));
      return false;
    }
  }, [contextService, intl, supportsList]);

  const readRootInfo = useCallback(async () => {
    const getRootInfo = contextService.getIndexRootInfo;
    if (typeof getRootInfo !== "function") return;
    try {
      const info = await getRootInfo.call(contextService);
      if (mountedRef.current) setRootInfo(info);
    } catch (cause) {
      logger.debug("[context-engine-settings] 读取索引根目录信息失败", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }, [contextService]);

  /** 单一订阅：Host 推送只更新已列出的行，不触发任何新一轮读取。 */
  useEffect(() => {
    const subscribe = contextService.onDidChangeStatus;
    if (typeof subscribe !== "function") return undefined;
    let subscription: { dispose(): void } | null = null;
    try {
      subscription = subscribe((next) => {
        if (!mountedRef.current) return;
        const key = normalizeWorkspaceKey(next.workspacePath);
        setRows((previous) =>
          previous.map((row) =>
            normalizeWorkspaceKey(row.target.path) === key
              ? { ...row, snapshot: next, loading: false }
              : row,
          ),
        );
      });
    } catch (cause) {
      logger.debug("[context-engine-settings] 订阅索引状态失败", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
    return () => subscription?.dispose();
  }, [contextService]);

  /** 唯一定时器：有行在构建 3s，全闲 20s；递归 setTimeout 让间隔随状态收敛。 */
  useEffect(() => {
    let disposed = false;
    let timer: number | null = null;
    const schedule = (busy: boolean) => {
      if (disposed) return;
      timer = window.setTimeout(
        () => {
          void readStatuses().then(schedule);
          void readRootInfo();
        },
        busy ? INDEX_ACTIVE_POLL_MS : INDEX_IDLE_POLL_MS,
      );
    };
    void readRootInfo();
    // 首次读取完成后才起定时器：目标集合尚未就绪时读到的空集不应占住一个轮询周期。
    void readStatuses().then(schedule);
    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [readRootInfo, readStatuses]);

  const updateRow = useCallback((path: string, patch: Partial<IndexWorkspaceRowState>) => {
    const key = normalizeWorkspaceKey(path);
    setRows((previous) =>
      previous.map((row) =>
        normalizeWorkspaceKey(row.target.path) === key ? { ...row, ...patch } : row,
      ),
    );
  }, []);

  const runAction = useCallback(
    async (
      path: string,
      action: IndexRowAction,
      operation: () => Promise<ContextStatusSnapshot | void>,
    ) => {
      updateRow(path, { pending: action, error: undefined });
      try {
        const next = await operation();
        if (next) updateRow(path, { snapshot: next, loading: false, pending: undefined });
        else updateRow(path, { pending: undefined });
        void readRootInfo();
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        logger.warn(`[context-engine-settings] 索引动作失败: ${action}`, {
          path,
          error: message,
        });
        updateRow(path, { pending: undefined, error: message });
      }
    },
    [readRootInfo, updateRow],
  );

  const rebuild = useCallback(
    async (path: string) => {
      await runAction(path, "rebuild", () => contextService.refresh(path));
    },
    [contextService, runAction],
  );

  const pause = useCallback(
    async (path: string) => {
      const action = contextService.pauseIndexing;
      if (typeof action !== "function") return;
      await runAction(path, "pause", () => action.call(contextService, path));
    },
    [contextService, runAction],
  );

  const resume = useCallback(
    async (path: string) => {
      const action = contextService.resumeIndexing;
      if (typeof action !== "function") return;
      await runAction(path, "resume", () => action.call(contextService, path));
    },
    [contextService, runAction],
  );

  const cancel = useCallback(
    async (path: string) => {
      const action = contextService.cancelIndexing;
      if (typeof action !== "function") return;
      await runAction(path, "cancel", () => action.call(contextService, path));
    },
    [contextService, runAction],
  );

  /**
   * v3 M4：唯一会触发建库的用户动作。
   * 页面本身（读状态、打开设置页）永远不建库，所以这里不做任何自动判断——不猜仓库大小、
   * 不看文件数，用户点了一下才写开关并开始构建。
   */
  const enable = useCallback(
    async (path: string) => {
      const action = contextService.enableIndex;
      if (typeof action !== "function") return;
      await runAction(path, "enable", () => action.call(contextService, path));
    },
    [contextService, runAction],
  );

  /** 关闭只停增量与监听，保留磁盘索引库；重新启用继续用同一份库。 */
  const disable = useCallback(
    async (path: string) => {
      const action = contextService.disableIndex;
      if (typeof action !== "function") return;
      await runAction(path, "disable", () => action.call(contextService, path));
    },
    [contextService, runAction],
  );

  const remove = useCallback(
    async (path: string) => {
      const action = contextService.deleteIndex;
      if (typeof action !== "function") return;
      await runAction(path, "delete", async () => {
        await action.call(contextService, path);
        // 服务端删库后会广播 idle；这里再补一版本地快照，保证行立即回零。
        // 删库同时摘掉开关条目，所以这份合成快照必须是「未启用」。
        return {
          workspacePath: path,
          indexEnabled: false,
          ready: false,
          indexing: false,
          fileCount: 0,
          symbolCount: 0,
          chunkCount: 0,
          edgeCount: 0,
          vectorCount: 0,
          fileSummaryCount: 0,
          fileVectorCount: 0,
          cochangeEdgeCount: 0,
          watching: false,
          lastIndexedAt: null,
          lineageCommits: 0,
          lineageIndexing: false,
          indexState: "idle" as const,
        };
      });
    },
    [contextService, runAction],
  );

  const exportDiagnostics = useCallback(
    async (path: string): Promise<IndexExportResult> => {
      const exportFn = contextService.exportDiagnostics;
      if (typeof exportFn !== "function") {
        return { ok: false, error: "unsupported" };
      }
      updateRow(path, { pending: "export", error: undefined });
      try {
        const json = await exportFn.call(contextService, path);
        const bytes = new TextEncoder().encode(json);
        const saved = await saveDiagnosticsFile(path, bytes, platform);
        updateRow(path, { pending: undefined });
        return saved;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        logger.warn("[context-engine-settings] 导出索引诊断失败", { path, error: message });
        updateRow(path, { pending: undefined, error: message });
        return { ok: false, error: message };
      }
    },
    [contextService, platform, updateRow],
  );

  const openWorkspace = useCallback(
    (path: string, workspaceIdentity?: string) => {
      const store = tabStoreApi.getState();
      const activated = store.activateTabByPath(
        path,
        workspaceIdentity ? { workspaceIdentity } : undefined,
      );
      if (!activated) {
        store.ensureWorkspaceTab(path, workspaceIdentity ? { workspaceIdentity } : undefined);
        store.activateTabByPath(path, workspaceIdentity ? { workspaceIdentity } : undefined);
      }
    },
    [tabStoreApi],
  );

  const totals = useMemo<IndexOverviewTotals>(() => {
    const totals: IndexOverviewTotals = {
      workspaceCount: rows.length,
      enabledCount: 0,
      disabledCount: 0,
      fileCount: 0,
      chunkCount: 0,
      symbolCount: 0,
      vectorCount: 0,
      buildingCount: 0,
      failedCount: 0,
      totalBytes: 0,
    };
    for (const row of rows) {
      const snapshot = row.snapshot;
      // 计数只统计已读到的行：未读到时既不算启用也不算未启用，避免设置页打开瞬间
      // 先闪一版「全部未启用」再翻成真实状态。
      // 旧 Host 没有 indexEnabled 字段：按已启用计，避免把历史行为显示成「未启用」。
      if (snapshot) {
        if (snapshot.indexEnabled === false) totals.disabledCount += 1;
        else totals.enabledCount += 1;
      }
      if (row.pending === "rebuild" || row.pending === "enable" || snapshot?.indexing) {
        totals.buildingCount += 1;
      }
      if (snapshot?.indexState === "error" || row.error) totals.failedCount += 1;
      if (!snapshot) continue;
      totals.fileCount += snapshot.fileCount;
      totals.chunkCount += snapshot.chunkCount ?? 0;
      totals.symbolCount += snapshot.symbolCount;
      totals.vectorCount += (snapshot.vectorCount ?? 0) + (snapshot.fileVectorCount ?? 0);
      totals.totalBytes += snapshot.indexBytes ?? 0;
    }
    // 根目录统计覆盖「在页面上已不可见但仍占盘」的旧工作区，有值时以它为准。
    if (rootInfo) totals.totalBytes = rootInfo.totalBytes;
    return totals;
  }, [rootInfo, rows]);

  return {
    rows,
    totals,
    rootInfo,
    supportsList,
    supportsLifecycle,
    supportsIndexToggle,
    loading,
    ...(readError ? { readError } : {}),
    rebuild,
    pause,
    resume,
    cancel,
    enable,
    disable,
    remove,
    exportDiagnostics,
    openWorkspace,
  };
}

/**
 * 诊断 JSON 落盘：桌面/Web 走 `IPlatformService.saveFile`（原生另存为 / 浏览器下载）。
 *
 * 平台没有 saveFile 时退回剪贴板，保证「导出诊断」在任何宿主都有可用结果。
 */
async function saveDiagnosticsFile(
  path: string,
  bytes: Uint8Array,
  platform?: IPlatformService | null,
): Promise<IndexExportResult> {
  const fileName = `zcode-index-diagnostics-${workspaceLabelOf(path)}.json`;
  const saveFile = platform?.saveFile;
  if (saveFile) {
    // 复制到独立 ArrayBuffer：bytes 可能只是 TextEncoder 结果的视图。
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const result = await saveFile({ data: buffer as ArrayBuffer, suggestedName: fileName });
    if (result.canceled) return { ok: false, canceled: true };
    if (!result.success) return { ok: false, error: result.error ?? "save_failed" };
    return { ok: true, ...(result.path ? { path: result.path } : {}) };
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(new TextDecoder().decode(bytes));
    return { ok: true };
  }
  return { ok: false, error: "unsupported" };
}
