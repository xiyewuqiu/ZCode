import type { ModelId, ProviderId } from "./config/index.js";
import type { ProviderConfig } from "./config/index.js";
import {
  ProviderRegistry,
  type ModelSelection,
  type ModelSelectionValidation,
  type ProviderRegistryView,
} from "./registry.js";
import {
  ProviderConfigResolver,
  type ProviderConfigResolution,
  type Provider,
  type ProviderModel,
} from "./resolver.js";
import type {
  AccountProviderConfigSnapshot,
  ProviderConfigSnapshot,
  ProviderSource,
} from "./sources.js";
import type { ExternalModelCapabilityLookup } from "./external-model-capability.js";
export interface ProviderRegistryServiceSnapshot {
  readonly sourceRevisions: {
    readonly config: string;
    readonly account: string;
  };
  readonly config: ProviderConfigSnapshot;
  readonly account: AccountProviderConfigSnapshot;
  readonly resolution: ProviderConfigResolution;
  readonly registry: ProviderRegistryView;
}

export interface ProviderRegistryServiceChangedEvent {
  readonly snapshot: ProviderRegistryServiceSnapshot;
  readonly reasons: readonly string[];
}

export interface ProviderRegistryServiceRefreshErrorEvent {
  readonly error: unknown;
  readonly reasons: readonly string[];
}

export interface ProviderRegistryServiceDependencies {
  readonly configSource: ProviderSource<ProviderConfigSnapshot>;
  readonly accountSource: ProviderSource<AccountProviderConfigSnapshot>;
  readonly resolver?: ProviderConfigResolver;
  /**
   * 外部模型能力目录（models.dev），可选。
   *
   * 传一个「取当前目录」的函数而不是目录本身：目录是异步抓取的，Registry 可能在
   * 它到达之前就已经解析过一次。每次刷新重新取值，目录到达后补一次刷新即可生效。
   * 返回 null 时全链路按本地规则跑，与改造前完全一致。
   */
  readonly externalModelCapabilities?: () => ExternalModelCapabilityLookup | null;
}

interface RefreshWaiter {
  readonly generation: number;
  readonly resolve: (snapshot: ProviderRegistryServiceSnapshot) => void;
  readonly reject: (error: unknown) => void;
}

export class ProviderRegistryService {
  readonly #configSource: ProviderSource<ProviderConfigSnapshot>;
  readonly #accountSource: ProviderSource<AccountProviderConfigSnapshot>;
  readonly #resolver: ProviderConfigResolver;
  /**
   * 目录提供者是函数而不是快照值。
   *
   * 原因：目录是异步抓取的，Registry 可能在目录到达之前就已经启动并解析过一次。
   * 每次刷新都重新取一次当前值，目录到达后只需再刷新一次就能生效，
   * 不必重建整个 Service。
   */
  readonly #externalModelCapabilitiesProvider: () => ExternalModelCapabilityLookup | null;
  readonly #registry = new ProviderRegistry();
  readonly #changeListeners = new Set<(event: ProviderRegistryServiceChangedEvent) => void>();
  readonly #errorListeners = new Set<(event: ProviderRegistryServiceRefreshErrorEvent) => void>();
  readonly #sourceDisposers: Array<() => void> = [];
  readonly #pendingReasons = new Set<string>();
  readonly #refreshWaiters: RefreshWaiter[] = [];
  #snapshot: ProviderRegistryServiceSnapshot | null = null;
  #requestedGeneration = 0;
  #completedGeneration = 0;
  #refreshInFlight: Promise<void> | null = null;
  #started = false;
  #disposed = false;

  constructor(dependencies: ProviderRegistryServiceDependencies) {
    this.#configSource = dependencies.configSource;
    this.#accountSource = dependencies.accountSource;
    this.#resolver = dependencies.resolver ?? new ProviderConfigResolver();
    this.#externalModelCapabilitiesProvider =
      dependencies.externalModelCapabilities ?? (() => null);
  }

  async start(): Promise<void> {
    this.#assertNotDisposed();
    if (!this.#started) {
      this.#started = true;
      this.#sourceDisposers.push(
        this.#configSource.onDidChange((reason) => this.#refreshFromSource("config", reason)),
        this.#accountSource.onDidChange((reason) => this.#refreshFromSource("account", reason)),
      );
      await this.#requestRefresh("start");
      return;
    }
    // 启动只负责就绪；业务读取必须使用 getSnapshot，不能长期保留首次启动快照。
    if (!this.#snapshot) await this.#requestRefresh("start");
  }

  refresh(reason = "explicit"): Promise<ProviderRegistryServiceSnapshot> {
    this.#assertNotDisposed();
    if (!this.#started) throw new Error("ProviderRegistryService 必须先 start() 再 refresh()");
    return this.#requestRefresh(reason);
  }

  getSnapshot(): ProviderRegistryServiceSnapshot | null {
    return this.#snapshot;
  }

  getView(): ProviderRegistryView {
    return this.#registry.getView();
  }

  listProviders(): readonly Provider[] {
    return this.#registry.listProviders();
  }

  getProvider(providerId: ProviderId): Provider | undefined {
    return this.#registry.getProvider(providerId);
  }

  /**
   * 读取供应商的生效连接配置，不要求它当前有可执行模型。
   *
   * 与 `getProvider` 的分界是「解析层」vs「Registry 可执行层」：Registry 只发布有
   * 可执行模型的供应商，而操作连接事实（例如按 Base URL + Key 拉取远程模型列表）
   * 只要求配置存在。用 `getProvider` 判断存在性会把成员为空的供应商判成「不存在」，
   * 于是用户既拉不到模型、也没法补齐成员——一个自我封闭的死锁。
   *
   * 只返回配置，不暴露可执行性、成员或选择语义。
   */
  getProviderConfig(providerId: ProviderId): ProviderConfig | undefined {
    return this.#snapshot?.resolution.effectiveProviders.get(providerId);
  }

  getModel(providerId: ProviderId, modelId: ModelId): ProviderModel | undefined {
    return this.#registry.getModel(providerId, modelId);
  }

  validateSelection(selection: ModelSelection): ModelSelectionValidation {
    return this.#registry.validateSelection(selection);
  }

  onDidChange(listener: (event: ProviderRegistryServiceChangedEvent) => void): () => void {
    this.#changeListeners.add(listener);
    return () => this.#changeListeners.delete(listener);
  }

  onDidRefreshError(
    listener: (event: ProviderRegistryServiceRefreshErrorEvent) => void,
  ): () => void {
    this.#errorListeners.add(listener);
    return () => this.#errorListeners.delete(listener);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const dispose of this.#sourceDisposers.splice(0)) dispose();
    const error = new Error("ProviderRegistryService 已 dispose");
    for (const waiter of this.#refreshWaiters.splice(0)) waiter.reject(error);
    this.#changeListeners.clear();
    this.#errorListeners.clear();
  }

  #refreshFromSource(source: "config" | "account", reason: string): void {
    if (this.#disposed) return;
    void this.#requestRefresh(`${source}:${reason || "changed"}`).catch(() => {
      // Source 驱动的后台刷新通过 onDidRefreshError 报告；调用栈没有 Promise 消费者。
    });
  }

  #requestRefresh(reason: string): Promise<ProviderRegistryServiceSnapshot> {
    const generation = this.#requestedGeneration + 1;
    this.#requestedGeneration = generation;
    this.#pendingReasons.add(reason);
    const result = new Promise<ProviderRegistryServiceSnapshot>((resolve, reject) => {
      this.#refreshWaiters.push({ generation, resolve, reject });
    });
    this.#ensureRefreshLoop();
    return result;
  }

  #ensureRefreshLoop(): void {
    if (this.#refreshInFlight || this.#disposed) return;
    const refresh = this.#runRefreshLoop();
    this.#refreshInFlight = refresh;
    void refresh.then(
      () => this.#finishRefresh(refresh),
      (error: unknown) => {
        this.#rejectRefreshWaiters(this.#requestedGeneration, error);
        this.#finishRefresh(refresh);
      },
    );
  }

  #finishRefresh(refresh: Promise<void>): void {
    if (this.#refreshInFlight !== refresh) return;
    this.#refreshInFlight = null;
    if (this.#completedGeneration < this.#requestedGeneration) this.#ensureRefreshLoop();
  }

  async #runRefreshLoop(): Promise<void> {
    const reasons = new Set<string>();
    while (this.#completedGeneration < this.#requestedGeneration) {
      const generation = this.#requestedGeneration;
      for (const reason of this.#pendingReasons) reasons.add(reason);
      this.#pendingReasons.clear();

      let config: ProviderConfigSnapshot;
      let account: AccountProviderConfigSnapshot;
      try {
        [config, account] = await Promise.all([
          this.#configSource.read(),
          this.#accountSource.read(),
        ]);
      } catch (error) {
        if (generation < this.#requestedGeneration) continue;
        this.#completedGeneration = generation;
        this.#emitRefreshError(error, reasons);
        this.#rejectRefreshWaiters(generation, error);
        return;
      }

      if (generation < this.#requestedGeneration) continue;
      this.#assertNotDisposed();

      if (account.basedOnZCodeBuiltinRevision !== config.zcodeBuiltinRevision) {
        // Built-in 已变化但 Account 仍基于旧事实时，继续服务上一份完整 Registry。
        // 当前 generation 结束；等待 Account Source 的后续 change 再一次性发布最终组合。
        this.#completedGeneration = generation;
        if (this.#snapshot) this.#resolveRefreshWaiters(generation, this.#snapshot);
        reasons.clear();
        continue;
      }

      if (this.#hasSameSourceRevisions(config, account)) {
        this.#completedGeneration = generation;
        this.#resolveRefreshWaiters(generation, this.#snapshot!);
        reasons.clear();
        continue;
      }

      try {
        const externalCapabilities = this.#externalModelCapabilitiesProvider();
        const resolution = this.#resolver.resolve({
          zcodeBuiltinProviders: config.zcodeBuiltinProviders,
          zcodeBuiltinProviderTemplates: config.zcodeBuiltinProviderTemplates,
          personalProviders: config.personalProviders,
          zcodeBuiltinModelRules: config.zcodeBuiltinModelRules,
          personalModels: config.personalModels,
          accountProviders: account.providers,
          accountStates: account.states,
          personalProviderOrder: config.personalProviderOrder,
          ...(externalCapabilities ? { externalModelCapabilities: externalCapabilities } : {}),
        });
        this.#registry.replace(resolution.registryProviders, [...reasons].join(","));
        const snapshot = Object.freeze({
          sourceRevisions: Object.freeze({
            config: config.revision,
            account: account.revision,
          }),
          config: Object.freeze({ ...config }),
          account: freezeAccountSnapshot(account),
          resolution,
          registry: this.#registry.getView(),
        });
        this.#snapshot = snapshot;
        this.#completedGeneration = generation;
        this.#resolveRefreshWaiters(generation, snapshot);
        this.#emitChanged(snapshot, reasons);
        reasons.clear();
      } catch (error) {
        this.#completedGeneration = generation;
        this.#emitRefreshError(error, reasons);
        this.#rejectRefreshWaiters(generation, error);
        return;
      }
    }
  }

  #resolveRefreshWaiters(generation: number, snapshot: ProviderRegistryServiceSnapshot): void {
    const remaining: RefreshWaiter[] = [];
    for (const waiter of this.#refreshWaiters) {
      if (waiter.generation <= generation) waiter.resolve(snapshot);
      else remaining.push(waiter);
    }
    this.#refreshWaiters.splice(0, this.#refreshWaiters.length, ...remaining);
  }

  #rejectRefreshWaiters(generation: number, error: unknown): void {
    const remaining: RefreshWaiter[] = [];
    for (const waiter of this.#refreshWaiters) {
      if (waiter.generation <= generation) waiter.reject(error);
      else remaining.push(waiter);
    }
    this.#refreshWaiters.splice(0, this.#refreshWaiters.length, ...remaining);
  }

  #hasSameSourceRevisions(
    config: ProviderConfigSnapshot,
    account: AccountProviderConfigSnapshot,
  ): boolean {
    return (
      this.#snapshot?.sourceRevisions.config === config.revision &&
      this.#snapshot.sourceRevisions.account === account.revision
    );
  }

  #emitChanged(snapshot: ProviderRegistryServiceSnapshot, reasons: ReadonlySet<string>): void {
    const event = Object.freeze({
      snapshot,
      reasons: Object.freeze([...reasons]),
    });
    for (const listener of this.#changeListeners) listener(event);
  }

  #emitRefreshError(error: unknown, reasons: ReadonlySet<string>): void {
    const event = Object.freeze({
      error,
      reasons: Object.freeze([...reasons]),
    });
    for (const listener of this.#errorListeners) listener(event);
  }

  #assertNotDisposed(): void {
    if (this.#disposed) throw new Error("ProviderRegistryService 已 dispose");
  }
}

function freezeAccountSnapshot(
  snapshot: AccountProviderConfigSnapshot,
): AccountProviderConfigSnapshot {
  return Object.freeze({
    revision: snapshot.revision,
    basedOnZCodeBuiltinRevision: snapshot.basedOnZCodeBuiltinRevision,
    providers: snapshot.providers,
    ...(snapshot.states ? { states: snapshot.states } : {}),
  });
}
