import type {
  ContextEmbeddingSettings,
  ContextEmbeddingTestResult,
  ContextRerankSettings,
  ContextRerankTestResult,
  ContextStatusSnapshot,
} from "@zcode/shared";
import type { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import type { buildRegistryModelSelectGroups } from "@/lib/modelSelectionGroups.js";

export type PromptEnhancerModelSelection = {
  providerId: string;
  modelId: string;
};

export interface ContextEngineSettingsSectionProps {
  workspacePath?: string | null;
  workspaceIdentity?: string;
}

/**
 * UI 只消费 Context Engine 的读面（v3 管理动作见 `contract.index.ts`）。
 *
 * v3 起 `getStatus` 也不再触发建库（建库只由首次真实查询或显式 refresh 触发）；
 * 但批量列表仍必须走 `ContextIndexAdminPort.listIndexStatuses`——它是唯一保证
 * 「不为未打开的工作区创建引擎、不打开 SQLite」的读面。
 */
export interface ContextServicePort {
  getStatus(workspacePath: string): Promise<ContextStatusSnapshot>;
  refresh(workspacePath: string): Promise<ContextStatusSnapshot>;
  onDidChangeStatus?: (listener: (status: ContextStatusSnapshot) => void) => {
    dispose(): void;
  };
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
