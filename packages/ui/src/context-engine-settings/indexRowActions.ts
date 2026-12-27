import type { IndexWorkspaceRowState } from "./indexOverviewProjection.js";

/**
 * 索引管理页行内动作的可见/可用判定（纯函数，便于钉死产品规则）。
 *
 * 为什么要单独抽出来：未启用行曾经只渲染「启用索引」，用户想清掉关闭前留下的磁盘索引库时
 * 只能「先启用 → 再删除」，既多余又会顺带建一次库。规则改成：
 * - 未启用行仍然显示「删除索引」（Host 实现 deleteIndex 时）；
 * - 关闭态的只读摘要可能缺计数（没有 summary 就是全零），无法据此判断磁盘上有没有库，
 *   所以删除**不按** `neverIndexed` 禁用——`deleteIndex` 对不存在的库是幂等 no-op；
 * - 只有已启用且确认从未建过库的行，才把删除按钮按灰（避免给用户「删了东西」的错觉）。
 */
export interface IndexRowActionAvailability {
  /** 「启用索引」：未启用且 Host 支持开关。 */
  enable: boolean;
  /** 「删除索引」：Host 支持删除就显示，关闭态也显示。 */
  delete: boolean;
  /** 删除按钮是否按灰（只是禁用，不是隐藏）。 */
  deleteDisabled: boolean;
}

export function resolveIndexRowActions(input: {
  supportsIndexToggle: boolean;
  supportsDelete: boolean;
  /** 快照中的真实开关态；仅缺少该字段的旧 Host 视为已启用。 */
  indexEnabled: boolean;
  /** 行内动作进行中：全部动作禁用，不隐藏。 */
  busy: boolean;
  /** 已启用行的「从没建过库」判定；关闭态不可信，调用方只在已启用时传真实值。 */
  neverIndexed: boolean;
}): IndexRowActionAvailability {
  return {
    enable: !input.indexEnabled && input.supportsIndexToggle,
    delete: input.supportsDelete,
    deleteDisabled: input.busy || (input.indexEnabled && input.neverIndexed),
  };
}

/** 弹窗打开后仍会收到状态推送，行按钮和确认按钮必须按同一份最新快照判定。 */
export function getWorkspaceIndexActions(row: IndexWorkspaceRowState): IndexRowActionAvailability {
  const { snapshot } = row;
  // 缺摘要时 idle 和零计数不代表磁盘空；未明确返回占用或读取报错，不能据此挡住清理重试。
  const neverIndexed = Boolean(
    snapshot &&
      !snapshot.ready &&
      !snapshot.indexing &&
      !snapshot.lastError &&
      (snapshot.indexState ?? "idle") === "idle" &&
      snapshot.lastIndexedAt === null &&
      snapshot.fileCount === 0 &&
      snapshot.indexBytes === 0,
  );
  return resolveIndexRowActions({
    supportsIndexToggle: snapshot !== null && row.supportsIndexToggle,
    supportsDelete: snapshot !== null && row.supportsDelete,
    indexEnabled: snapshot?.indexEnabled !== false,
    busy: row.pending !== undefined,
    neverIndexed,
  });
}
