/** 只从本代已确认的行快照与能力投影展示和动作条件，不持有订阅或轮询。 */
import {
  isContextVectorIndexing,
  resolveContextIndexState,
  type ContextIndexRootInfo,
  type ContextStatusSnapshot,
} from "@zcode/shared";
import type { IndexService } from "./contract.index.js";
import type { IndexWorkspaceTarget } from "./indexWorkspaceRouting.js";

export const ACTION_METHODS = {
  rebuild: "refresh",
  pause: "pauseIndexing",
  resume: "resumeIndexing",
  cancel: "cancelIndexing",
  delete: "deleteIndex",
  export: "exportDiagnostics",
  enable: "enableIndex",
  disable: "disableIndex",
} as const;

export type IndexRowAction = keyof typeof ACTION_METHODS;
type Method = keyof IndexService;
// 注册表按 attachment 换代；本机则以实际服务实例为代。不同代即使复用外层代理，也要重新探测能力。
export type Generation = NonNullable<IndexWorkspaceTarget["attachment"]> | IndexService;
export type MissingMethods = ReadonlyMap<Generation, ReadonlySet<Method>>;

export interface IndexRoute extends IndexWorkspaceTarget {
  routeVersion: number;
  /** 外层访问器可能复用，必须在绑定时捕获代理，不能事后从旧 attachment 推断旧代。 */
  agentService: object | undefined;
}

export interface IndexRowData {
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

export function supports(target: IndexWorkspaceTarget, method: Method, missing: MissingMethods): boolean {
  // ProxyChannel 读取任意方法都会返回函数，typeof 只能识别非代理的旧实现。
  const { service, attachment } = target;
  return Boolean(service && !missing.get(attachment ?? service)?.has(method) &&
    typeof service[method] === "function");
}

export function projectRow(row: IndexRowData, missing: MissingMethods): IndexWorkspaceRowState {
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

export function isIndexActionAllowed(row: IndexWorkspaceRowState, action: IndexRowAction): boolean {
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

export function summarize(rows: IndexWorkspaceRowState[], rootInfo: ContextIndexRootInfo | null) {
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

/** 工作区和汇总按同一单位与精度展示索引占用。 */
export function formatIndexBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exponent = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** exponent;
  const digits = exponent === 0 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[exponent]}`;
}
