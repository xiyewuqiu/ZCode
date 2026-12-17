/**
 * 远程模型条目的协议投影。
 *
 * 为什么单独成模块：这个映射过去在两处各写了一遍
 * （`zcodeAgentService.listRemoteModels` 与 `workspace-model-runtime.listProviderRemoteModels`），
 * 两处都是 `{ modelId, ...(displayName ? { displayName } : {}) }` 的显式重建。
 * 加 models.dev 能力字段时两处都漏了——协议里字段可选，所以类型检查不报错、
 * 运行时无异常，UI 的能力徽标永远空白。同一份逻辑写两遍，就必然漏两遍。
 *
 * 抽取成纯函数后可以逐字段钉住它，也让「协议形状」只有一个所有者。
 */

/** 上游发现端点的原始条目；能力字段来自 models.dev，未知时为 null/undefined。 */
export interface RemoteModelWireEntry {
  readonly modelId: string;
  readonly displayName?: string | null;
  readonly contextWindow?: number | null;
  readonly supportsImage?: boolean | null;
}

/** 协议形状的条目：可选字段缺席即「未知」。 */
export interface RemoteModelWireProjection {
  modelId: string;
  displayName?: string;
  contextWindow?: number;
  supportsImage?: boolean;
}

/**
 * 把远程模型条目投影成协议形状。
 *
 * 三条硬规则：
 * 1. `displayName` 为 null/undefined 时不出现在结果里（缺席即「没有名字」）；
 * 2. `contextWindow` 只接受正数——0 在 models.dev 表示「未知」，传下去会让
 *    自动压缩阈值塌成 0，等于「上下文一到就被判满」；
 * 3. `supportsImage` 保留 false：那是「明确不支持」，与缺少字段的「未知」不同。
 *    折叠掉 false 会让 UI 无法区分这两种情况。
 */
export function projectRemoteModelEntry(entry: RemoteModelWireEntry): RemoteModelWireProjection {
  return {
    modelId: entry.modelId,
    ...(entry.displayName === undefined || entry.displayName === null
      ? {}
      : { displayName: entry.displayName }),
    ...(typeof entry.contextWindow === "number" && entry.contextWindow > 0
      ? { contextWindow: entry.contextWindow }
      : {}),
    ...(typeof entry.supportsImage === "boolean" ? { supportsImage: entry.supportsImage } : {}),
  };
}

/** 列表级投影：保持顺序与长度，逐条走同一规则。 */
export function projectRemoteModelEntries(
  entries: readonly RemoteModelWireEntry[],
): RemoteModelWireProjection[] {
  return entries.map(projectRemoteModelEntry);
}
