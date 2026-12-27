/** 全局索引管理页的唯一数据 owner：按目标服务批读和订阅，全页共用一个轮询时钟。 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  isContextVectorIndexing,
  resolveContextIndexState,
  type ContextIndexRootInfo,
  type ContextStatusSnapshot,
  type IPlatformService,
} from "@zcode/shared";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useTabStore, useTabStoreApi } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { isProxyMethodNotFoundError, type IndexService } from "./contract.index.js";
import {
  collectIndexTargets,
  isLiveIndexRoute,
  matchIndexSnapshot,
  sameIndexRoute,
  workspaceLabelOf,
  type IndexWorkspaceTarget,
} from "./indexWorkspaceRouting.js";

const INDEX_ACTIVE_POLL_MS = 3_000;
const INDEX_IDLE_POLL_MS = 20_000;
const EMPTY_PROJECTS: readonly string[] = [];
const ACTION_METHODS = {
  rebuild: "refresh",
  pause: "pauseIndexing",
  resume: "resumeIndexing",
  cancel: "cancelIndexing",
  delete: "deleteIndex",
  export: "exportDiagnostics",
  enable: "enableIndex",
  disable: "disableIndex",
} as const;

type IndexRowAction = keyof typeof ACTION_METHODS;
type Method = keyof IndexService;
// 注册表按 attachment 换代；本机则以实际服务实例为代。不同代即使复用外层代理，也要重新探测能力。
type Generation = NonNullable<IndexWorkspaceTarget["attachment"]> | IndexService;
type MissingMethods = ReadonlyMap<Generation, ReadonlySet<Method>>;

interface IndexRoute extends IndexWorkspaceTarget {
  routeVersion: number;
  /** 外层访问器可能复用，必须在绑定时捕获代理，不能事后从旧 attachment 推断旧代。 */
  agentService: object | undefined;
}

interface IndexRowData {
  target: IndexRoute;
  snapshot: ContextStatusSnapshot | null;
  pending?: IndexRowAction;
  error?: string;
  /** 请求发起序号；慢批读不得覆盖期间收到的推送或已提交的动作。 */
  revision: number;
  /** 写操作完成后，等待一次在完成之后发起的批读再接收推送。 */
  awaitingRead?: boolean;
  readState: "loading" | "ready" | "failed";
}

export interface IndexWorkspaceRowState
  extends Omit<IndexRowData, "revision" | "awaitingRead" | "readState"> {
  readState: IndexRowData["readState"] | "offline" | "unsupported";
  indexState?: NonNullable<ContextStatusSnapshot["indexState"]> | "disabled";
  vectorIndexing: boolean;
  supportsLifecycle: { pause: boolean; resume: boolean; cancel: boolean };
  supportsIndexToggle: boolean;
  supportsDelete: boolean;
  supportsExport: boolean;
  supportsRebuild: boolean;
}

export interface IndexOverviewTotals {
  workspaceCount: number;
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
  path?: string;
  error?: string;
}

function supports(target: IndexWorkspaceTarget, method: Method, missing: MissingMethods): boolean {
  // ProxyChannel 读取任意方法都会返回函数，typeof 只能识别非代理的旧实现。
  const { service, attachment } = target;
  return Boolean(service && !missing.get(attachment ?? service)?.has(method) &&
    typeof service[method] === "function");
}

function projectRow(row: IndexRowData, missing: MissingMethods): IndexWorkspaceRowState {
  const { target, pending, error } = row;
  const has = (method: Method) => supports(target, method, missing);
  const readState = !target.service ? "offline" : !has("listIndexStatuses") ? "unsupported" : row.readState;
  // 读取失败、离线和不支持都不是未启用；不能拿旧快照继续渲染成可操作事实。
  const snapshot = readState === "ready" ? row.snapshot : null;
  // 行、汇总和定时器共享同一份投影。队列可与代码构建并存，向量数和首批可用都不是完成凭据。
  const vectorIndexing = snapshot !== null && isContextVectorIndexing(snapshot);
  const indexState = !snapshot ? undefined : snapshot.indexEnabled === false ? "disabled" : resolveContextIndexState(snapshot);
  return {
    target,
    pending,
    error,
    readState,
    snapshot,
    indexState,
    vectorIndexing,
    supportsRebuild: has("refresh"),
    supportsLifecycle: {
      pause: has("pauseIndexing"),
      resume: has("resumeIndexing"),
      cancel: has("cancelIndexing"),
    },
    supportsIndexToggle: snapshot?.indexEnabled !== undefined &&
      has(snapshot.indexEnabled ? "disableIndex" : "enableIndex"),
    supportsDelete: has("deleteIndex"),
    supportsExport: has("exportDiagnostics"),
  };
}

function isIndexActionAllowed(row: IndexWorkspaceRowState, action: IndexRowAction): boolean {
  switch (action) {
    case "rebuild":
      // refresh 会解除内核暂停；暂停态必须先显式继续，不能被重建按钮偷着恢复。
      return row.indexState !== "disabled" && row.indexState !== "paused";
    case "pause":
    case "cancel":
      // 向量/摘要补算不是代码建库，不能用暂停/取消代码任务的动作去越权操纵它。
      return row.indexState === "building";
    case "resume":
      return row.indexState === "paused";
    case "enable":
      return row.indexState === "disabled";
    case "disable":
      return row.indexState !== "disabled";
    case "delete":
    case "export":
      return true;
  }
}

function summarize(rows: IndexWorkspaceRowState[], rootInfo: ContextIndexRootInfo | null) {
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
    if (!snapshot) {
      // row.error 还承载导出/动作失败；汇总只把读失败算进索引失败。
      if (row.readState === "failed") totals.failedCount += 1;
      continue;
    }
    // 关闭只停构建并保留磁盘库；跨 Host 无共同根，仍需合计可见占用和本次摘要读取错误。
    totals.totalBytes += snapshot.indexBytes ?? 0;
    if (row.indexState === "error" || snapshot.indexState === "error") totals.failedCount += 1;
    if (snapshot.indexEnabled === false) {
      totals.disabledCount += 1;
      continue;
    }
    totals.enabledCount += 1;
    // 命令尚未受理不能算建库；向量补算由 row.indexState 投影为 idle。
    if (row.indexState === "building") totals.buildingCount += 1;
    totals.fileCount += snapshot.fileCount;
    totals.chunkCount += snapshot.chunkCount ?? 0;
    totals.symbolCount += snapshot.symbolCount;
    totals.vectorCount += (snapshot.vectorCount ?? 0) + (snapshot.fileVectorCount ?? 0);
  }
  if (rootInfo) totals.totalBytes = rootInfo.totalBytes;
  return totals;
}

interface HostReader {
  targets: readonly IndexWorkspaceTarget[];
  poll(afterAction?: boolean): void;
  dispose(): void;
}

type UpdateRows = (update: (rows: IndexRowData[]) => IndexRowData[]) => void;
type MarkMissing = (targets: readonly IndexWorkspaceTarget[], method: Method) => void;

/** 每个服务独立拥有一个订阅和一次在途批读；其他 Host 的重连、语言或行按钮变化不重启它。 */
function createHostReader(
  service: IndexService,
  targets: IndexWorkspaceTarget[],
  isLive: (target: IndexWorkspaceTarget) => boolean,
  nextRevision: () => number,
  updateRows: UpdateRows,
  markMissing: MarkMissing,
  canSubscribe: boolean,
): HostReader {
  const members = new Set(targets);
  const paths = targets.map((target) => target.path);
  let disposed = false;
  let reading = false;
  let trailing = false;
  let confirmationPushes: Set<IndexWorkspaceTarget> | undefined;
  let subscription: { dispose(): void } | undefined;
  // 旧代理可能有推送却没有批查。探测期间先缓存推送，确认读面后才开放操作。
  let initialPushes: Map<IndexWorkspaceTarget, ContextStatusSnapshot> | undefined = new Map();
  const current = () => !disposed && targets.every(isLive);

  function dispose() {
    if (disposed) return;
    disposed = true;
    initialPushes = undefined;
    try {
      subscription?.dispose();
    } catch (cause) {
      // 旧连接注销失败不能妨碍其余 Host 清理。
      logger.debug("[context-engine-settings] 注销索引状态订阅失败", { error: String(cause) });
    }
  }

  function subscribe() {
    if (!canSubscribe) return;
    try {
      subscription = service.onDidChangeStatus?.((snapshot) => {
        if (disposed) return;
        const target = matchIndexSnapshot(targets, snapshot);
        if (!target || !isLive(target)) return;
        confirmationPushes?.add(target);
        if (initialPushes) {
          initialPushes.set(target, snapshot);
          return;
        }
        const revision = nextRevision();
        updateRows((rows) => rows.map((row) =>
          row.target === target && row.revision < revision && !row.awaitingRead &&
          (!row.pending || row.pending === "export")
            ? { ...row, snapshot, readState: "ready", revision }
            : row,
        ));
      });
      // 旧 Host 即便没有返回句柄也不能在每次轮询时重复挂监听。
      canSubscribe = false;
    } catch (cause) {
      if (!current()) return;
      if (isProxyMethodNotFoundError(cause, "onDidChangeStatus")) {
        canSubscribe = false;
        markMissing(targets, "onDidChangeStatus");
      } else {
        logger.debug("[context-engine-settings] 订阅索引状态失败", { error: String(cause) });
      }
    }
  }

  async function read(afterAction = false) {
    reading = true;
    const revision = nextRevision();
    const pushed = afterAction ? new Set<IndexWorkspaceTarget>() : undefined;
    confirmationPushes = pushed;
    const received = new Map<IndexWorkspaceTarget, ContextStatusSnapshot>();
    let failed = false;
    try {
      const snapshots = await service.listIndexStatuses!(paths, { startIndexing: false });
      if (!current()) return;
      for (const snapshot of snapshots) {
        const target = matchIndexSnapshot(targets, snapshot);
        if (target) received.set(target, snapshot);
      }
    } catch (cause) {
      if (!current()) return;
      if (isProxyMethodNotFoundError(cause, "listIndexStatuses")) {
        dispose();
        markMissing(targets, "listIndexStatuses");
        return;
      }
      failed = true;
      logger.debug("[context-engine-settings] 读取索引状态失败", { error: String(cause) });
    } finally {
      reading = false;
      confirmationPushes = undefined;
    }
    if (!current()) return;
    if (initialPushes) {
      for (const [target, snapshot] of initialPushes) received.set(target, snapshot);
      initialPushes = undefined;
    }
    updateRows((rows) => rows.map((row) => {
      if (!members.has(row.target) || row.revision > revision || (row.pending && row.pending !== "export")) {
        return row;
      }
      // 动作确认期间的推送没有服务端序号，既可能是旧帧，也可能是建库完成。先解除栅栏，
      // 再用一次普通批读确认当前值，不能让跨过推送的慢读覆盖状态或等到下一次空闲轮询。
      if (row.awaitingRead && pushed?.has(row.target)) return { ...row, revision, awaitingRead: false };
      // 身份矛盾或缺行不能抹掉本代已确认的快照；真正的批读失败则明确展示 failed。
      const snapshot = received.get(row.target) ?? (failed ? null : row.snapshot);
      return { ...row, snapshot, revision, awaitingRead: false, readState: snapshot ? "ready" : "failed" };
    }));
    // 只有新的写操作才再次进入确认读；普通补读期间的推送按 revision 排序，不自激轮询。
    if (trailing || pushed?.size) {
      const confirmNext = trailing;
      trailing = false;
      void read(confirmNext);
    }
  }

  return {
    targets,
    poll(afterAction = false) {
      if (!current()) return;
      subscribe();
      if (reading) trailing ||= afterAction;
      else void read(afterAction);
    },
    dispose,
  };
}

export function useIndexOverview(
  recentProjects: readonly string[] = EMPTY_PROJECTS,
  platform?: IPlatformService | null,
) {
  const { intl } = useZCodeIntl();
  const base = useBaseWorkspaceServices();
  const tabStoreApi = useTabStoreApi();
  const tabs = useTabStore(useShallow((state) => state.tabs.filter(isWorkspaceTab)));
  const registry = useRemoteWorkspaceSessionStore(useShallow((state) => ({
    sessionsById: state.sessionsById,
    sessionIdByWorkspaceIdentity: state.sessionIdByWorkspaceIdentity,
    sessionIdByWorkspacePath: state.sessionIdByWorkspacePath,
    connectionOverlayByWorkspaceKey: state.connectionOverlayByWorkspaceKey,
  })));
  const targets = useMemo(
    () => collectIndexTargets(tabs, recentProjects, base, registry),
    [base, recentProjects, registry, tabs],
  );
  const [data, setData] = useState<IndexRowData[]>([]);
  const [missing, setMissing] = useState<MissingMethods>(() => new Map());
  const [rootInfo, setRootInfo] = useState<ContextIndexRootInfo | null>(null);
  const routes = useRef(new Map<string, IndexRoute>());
  const nextRouteVersion = useRef(1);
  const readers = useRef(new Map<IndexService, HostReader>());
  const pending = useRef(new Set<IndexWorkspaceTarget>());
  const revision = useRef(0);
  const nextRevision = useCallback(() => ++revision.current, []);
  const refreshRoot = useRef<((afterAction?: boolean) => void) | null>(null);

  const isLive = useCallback((target: IndexWorkspaceTarget) => {
    const route = routes.current.get(target.workspaceKey);
    if (!route || route !== target || route.agentService !== target.attachment?.services.zcodeAgentService) {
      return false;
    }
    // 注册表可能先于 React 提交断连/换代；发请求和接收结果时都核对实际 attachment。
    const live = useRemoteWorkspaceSessionStore.getState();
    return isLiveIndexRoute(target, tabStoreApi.getState().tabs, live.baseServices ?? base, live);
  }, [base, tabStoreApi]);

  const markMissing = useCallback<MarkMissing>((group, method) => {
    setMissing((previous) => {
      const next = new Map(previous);
      for (const target of group) {
        const generation = target.attachment ?? target.service;
        if (generation) next.set(generation, new Set(next.get(generation)).add(method));
      }
      return next;
    });
  }, []);

  useLayoutEffect(() => {
    // 只在提交阶段分配路由代。稳定对象本身就是代号：移除后重现即使路径和 sessionId 相同也不复用。
    const previous = routes.current;
    const next = new Map<string, IndexRoute>();
    const generations = new Set<Generation>();
    for (const target of targets) {
      const old = previous.get(target.workspaceKey);
      const agentService = target.attachment?.services.zcodeAgentService;
      const route = old && sameIndexRoute(old, target) && old.agentService === agentService &&
        old.hostLabel === target.hostLabel
        ? old
        : { ...target, agentService, routeVersion: nextRouteVersion.current++ };
      next.set(route.workspaceKey, route);
      // 同一 attachment 内更换访问器也必须清掉旧代理的能力探测结果。
      if (route.service && (!old || old.attachment !== route.attachment ||
        (old.agentService === agentService && old.service === route.service))) {
        generations.add(route.attachment ?? route.service);
      }
    }
    routes.current = next;
    for (const target of pending.current) {
      if (next.get(target.workspaceKey) !== target) pending.current.delete(target);
    }
    const ordered = [...next.values()];
    setData((rows) => {
      if (rows.length === ordered.length && rows.every((row, i) => row.target === ordered[i])) return rows;
      const byTarget = new Map(rows.map((row) => [row.target, row]));
      return ordered.map<IndexRowData>((target) => byTarget.get(target) ?? {
        target, snapshot: null, revision: 0, readState: "loading",
      });
    });
    setMissing((previousMissing) => {
      if ([...previousMissing.keys()].every((generation) => generations.has(generation))) return previousMissing;
      return new Map([...previousMissing].filter(([generation]) => generations.has(generation)));
    });
  }, [targets]);

  useLayoutEffect(() => {
    const activeReaders = readers.current;
    const activeActions = pending.current;
    return () => {
      routes.current = new Map();
      activeActions.clear();
      for (const reader of activeReaders.values()) reader.dispose();
      activeReaders.clear();
    };
  }, []);

  useEffect(() => {
    const groups = new Map<IndexService, IndexWorkspaceTarget[]>();
    for (const target of targets) {
      const route = routes.current.get(target.workspaceKey);
      if (!route?.service || !supports(route, "listIndexStatuses", missing)) continue;
      const group = groups.get(route.service) ?? [];
      group.push(route);
      groups.set(route.service, group);
    }
    // 顺序变化不是换代。只撤下目标集合真正变化的组，保留其他 Host 的在途读与订阅。
    for (const [service, reader] of readers.current) {
      const group = groups.get(service);
      if (group && group.length === reader.targets.length && reader.targets.every((route) => group.includes(route))) {
        groups.delete(service);
        continue;
      }
      reader.dispose();
      readers.current.delete(service);
    }
    for (const [service, group] of groups) {
      const reader = createHostReader(service, group, isLive, nextRevision, setData, markMissing,
        group.some((target) => supports(target, "onDidChangeStatus", missing)));
      readers.current.set(service, reader);
      reader.poll();
    }
  }, [isLive, markMissing, missing, nextRevision, targets]);

  // 只有单一 Host 才有共同根。根读与列表批读各自单飞，慢统计不能阻塞列表，也不能反复被轮询作废。
  const first = data[0]?.target;
  const root = first?.service && supports(first, "getIndexRootInfo", missing) &&
    data.every(({ target }) => target.service === first.service && target.hostKey === first.hostKey &&
      supports(target, "listIndexStatuses", missing)) ? first : null;
  useLayoutEffect(() => {
    setRootInfo(null);
    const service = root?.service;
    if (!root || !service) return;
    let disposed = false;
    let reading = false;
    let trailing = false;
    const read = async (afterAction = false) => {
      if (disposed || !isLive(root)) return;
      if (reading) {
        trailing ||= afterAction;
        return;
      }
      reading = true;
      try {
        const info = await service.getIndexRootInfo!();
        if (!disposed && !trailing && isLive(root)) setRootInfo(info);
      } catch (cause) {
        if (disposed || !isLive(root)) return;
        setRootInfo(null);
        if (isProxyMethodNotFoundError(cause, "getIndexRootInfo")) {
          disposed = true;
          markMissing([root], "getIndexRootInfo");
        } else {
          logger.debug("[context-engine-settings] 读取索引根目录失败", { error: String(cause) });
        }
      } finally {
        reading = false;
        if (trailing && !disposed) {
          trailing = false;
          void read();
        }
      }
    };
    refreshRoot.current = read;
    void read();
    return () => {
      disposed = true;
      refreshRoot.current = null;
    };
  }, [isLive, markMissing, root]);

  const rows = useMemo(() => data.map((row) => projectRow(row, missing)), [data, missing]);
  const totals = useMemo(() => summarize(rows, rootInfo), [rows, rootInfo]);
  const active = totals.buildingCount > 0 || rows.some((row) => row.vectorIndexing);
  const readable = rows.some((row) => row.readState !== "offline" && row.readState !== "unsupported");
  useEffect(() => {
    if (!readable) return;
    // 活跃态变化立即换档，不等旧的 20s 空闲时钟到期；换档不重订阅，也不额外批读全部 Host。
    const interval = active ? INDEX_ACTIVE_POLL_MS : INDEX_IDLE_POLL_MS;
    let disposed = false;
    let timer = window.setTimeout(poll, interval);
    function poll() {
      if (disposed) return;
      // 先登记下一次句柄，即使本轮同步回调引发卸载，清理也能撤销它。
      timer = window.setTimeout(poll, interval);
      for (const reader of readers.current.values()) reader.poll();
      refreshRoot.current?.();
    }
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [active, readable]);

  const runAction = async (
    target: IndexWorkspaceTarget,
    action: IndexRowAction,
  ): Promise<IndexExportResult | undefined> => {
    const { service, path } = target;
    const method = ACTION_METHODS[action];
    const row = rows.find((item) => item.target === target);
    if (!service || !row?.snapshot || row.pending || pending.current.has(target) ||
      !isIndexActionAllowed(row, action) ||
      !supports(target, method, missing) || !isLive(target)) return;

    const writing = action !== "export";
    const patch = (values: Partial<IndexRowData>) => {
      // 导出只读，保存对话框打开时仍要接收推送；写操作的开始和结束都要排除更早发出的批读。
      const seq = writing ? nextRevision() : undefined;
      setData((previous) => previous.map((item) => item.target === target
        ? { ...item, ...values, revision: seq ?? item.revision }
        : item));
    };
    const isPending = () => pending.current.has(target) && isLive(target);
    pending.current.add(target);
    patch({ pending: action, error: undefined });
    let error: string | undefined;
    let snapshot: ContextStatusSnapshot | null | undefined;
    try {
      // 只能调用冻结路由上的服务；平台仅负责将目标 Host 返回的诊断保存到用户设备。
      const result = await service[method]!(path);
      if (!isPending()) return;
      if (action === "export" && typeof result === "string") {
        const saved = await saveDiagnosticsFile(path, new TextEncoder().encode(result), platform);
        if (!isPending()) return;
        error = saved.error;
        return saved;
      }
      if (action === "delete" && result === undefined) {
        // void 只确认删除已完成；锁释放后另一窗口能立即重启用。清空旧行等本代补读，不能伪造禁用快照。
        snapshot = null;
      } else if (writing && result && typeof result !== "string" &&
        matchIndexSnapshot(readers.current.get(service)?.targets ?? [], result) === target) {
        snapshot = result;
      } else {
        error = intl.formatMessage({ id: "settings.contextEngine.index.readFailed" });
        if (!writing) return { ok: false, error };
      }
    } catch (cause) {
      if (!isPending()) return;
      const unsupported = isProxyMethodNotFoundError(cause, method);
      if (unsupported) markMissing([target], method);
      error = unsupported
        ? intl.formatMessage({ id: "settings.contextEngine.index.actionUnsupported" })
        : cause instanceof Error ? cause.message : String(cause);
      if (!unsupported) logger.warn(`[context-engine-settings] 索引动作失败: ${action}`, { error });
      if (!writing && !unsupported) return { ok: false, error };
    } finally {
      // 旧动作不能解锁重连后的新行，也不能借复用的 service 去触发另一代的补读。
      const current = isPending();
      pending.current.delete(target);
      if (current) {
        patch({
          pending: undefined,
          error,
          ...(snapshot !== undefined ? { snapshot, readState: snapshot ? "ready" : "loading", awaitingRead: true } : {}),
        });
        if (writing) {
          const reader = readers.current.get(service);
          if (reader?.targets.includes(target)) reader.poll(true);
          if (snapshot !== undefined) refreshRoot.current?.(true);
        }
      }
    }
  };

  const openWorkspace = (target: IndexWorkspaceTarget) => {
    if (!isLive(target)) return;
    const store = tabStoreApi.getState();
    // 远端行只激活原 tab，不能在断连/关闭后按路径造出本机 tab。仅本机 recent 需要新建。
    store.activateTab(target.tabId ?? store.ensureWorkspaceTab(target.path));
  };

  return {
    rows,
    totals,
    rootInfo,
    supportsList: !rows.length || rows.some((row) => row.readState !== "unsupported"),
    runAction,
    openWorkspace,
  };
}

/** 诊断 JSON 落盘：桌面/Web 原生另存为或浏览器下载；没有 saveFile 时退到剪贴板。 */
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
