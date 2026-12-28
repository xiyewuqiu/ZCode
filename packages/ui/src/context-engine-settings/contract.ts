import type { TabId } from "@zcode/shared";
import type { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import type { buildRegistryModelSelectGroups } from "@/lib/modelSelectionGroups.js";

// 修复原因（2026-12-28）：基础端口若留在本文件，路由公开重导出会形成
// contract.ts → indexWorkspaceRouting.ts → contract.index.ts → contract.ts 的环。
// 抽到无反向依赖的叶子契约后，保留原公开导出与路由语义，同时让各契约按单向依赖聚合。
export type { ContextServicePort } from "./contract.context.js";

// 胶囊与管理页共用只读路由判定，不经页面入口加载设置组件，也不各自猜测当前 Host。
export {
  matchIndexSnapshot,
  resolveIndexTarget,
  sameIndexRoute,
  type IndexWorkspaceTarget,
} from "./indexWorkspaceRouting.js";

export type PromptEnhancerModelSelection = {
  providerId: string;
  modelId: string;
};

export interface ContextEngineSettingsSectionProps {
  workspacePath?: string | null;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  /** 旧远端 tab 可能还未写回 identity，此时不能仅凭路径高亮同名本机行。 */
  workspaceTabId?: TabId;
}

export interface CredentialServicePort {
  load(key: string): Promise<string | null | undefined>;
  save(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export type ModelSelectionServicePort = NonNullable<
  Parameters<typeof useModelSelectionServiceView>[0]
>;
export type ModelSelectionViewPort = Parameters<typeof buildRegistryModelSelectGroups>[1];
