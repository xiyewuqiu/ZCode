import type {
  ModelSelection,
  ModelSelectionValidation,
  Provider,
  ProviderConfig,
  ProviderModel,
  ProviderRegistryView,
} from "@zcode/provider";

export interface ProviderRegistryModelSource {
  getView(): ProviderRegistryView;
  getProvider(providerId: string): Provider | undefined;
  /**
   * 读取供应商的**生效连接配置**，不要求它当前有可执行模型。
   *
   * 为什么必须单独一个访问器：Registry 只发布可执行供应商，而「拉取模型」需要的是
   * 连接事实（Base URL / 凭据 / 出口策略）。成员为空的供应商不进入 Registry，
   * 若发现入口用 `getProvider()` 判断存在性就会形成死锁——
   * 无成员 → 不可执行 → 查不到 → 报「供应商不存在」→ 永远加不进成员。
   *
   * 该访问器只回答连接事实，不参与模型选择、执行门禁或成员判断。
   * 返回 undefined 表示该 providerId 在配置中确实不存在。
   */
  getProviderConfig?(providerId: string): ProviderConfig | undefined;
  getModel(providerId: string, modelId: string): ProviderModel | undefined;
  validateSelection(selection: ModelSelection): ModelSelectionValidation;
  onDidChange(listener: () => void): () => void;
}

export interface ResolvedRegistrySelection {
  readonly provider: Provider;
  readonly model: ProviderModel;
  readonly selection: ModelSelection;
}

export type RegistrySelectionFailure = Exclude<ModelSelectionValidation, { ok: true }>;
