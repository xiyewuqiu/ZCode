import type {
  ContextEmbeddingSettings,
  ContextEmbeddingTestResult,
  ContextRerankSettings,
  ContextRerankTestResult,
  TabId,
} from "@zcode/shared";
import type { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import type { buildRegistryModelSelectGroups } from "@/lib/modelSelectionGroups.js";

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

/**
 * UI 只消费 Context Engine 的读面（v3 管理动作见 `contract.index.ts`）。
 *
 * `ContextIndexAdminPort` 单独承载索引批读与管理动作；基础服务只保留端点连通性测试能力。
 * 管理页和胶囊只用批读状态，不回退到可能触发建库的旧版 `getStatus`。
 */
export interface ContextServicePort {
  testEmbeddingConnection?(
    settings: ContextEmbeddingSettings,
    apiKey?: string,
  ): Promise<ContextEmbeddingTestResult>;
  testRerankConnection?(
    settings: ContextRerankSettings,
    apiKey?: string,
  ): Promise<ContextRerankTestResult>;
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
