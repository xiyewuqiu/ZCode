import type { Logger } from "@zcode/contracts";
import { getContextEngine } from "@zcode/core";
import type { ContextStatusSnapshot, PromptEnhanceRequest, PromptEnhanceStreamEvent } from "@zcode/shared";

type ContextEngineLike = ReturnType<typeof getContextEngine>;

/**
 * `@zcode/rpc` 的 `Event<T>`（listener → IDisposable）与 services 里常见的
 * listener → unsubscribe 两种形状都满足；shared 不依赖 rpc，这里只声明调用形状。
 */
export type PromptEnhanceEventSource = (
  listener: (event: PromptEnhanceStreamEvent) => void,
) => (() => void) | { dispose(): void };

/**
 * CLI/TUI 侧的服务访问器。
 *
 * 独立 CLI 没有 Desktop 的 `IServiceAccessor`/ServiceCollection，但 core 已经持有
 * 进程级 workspace ContextEngine 注册表（工具调用共用同一实例）。这里只做两件事：
 * 把该注册表投影成 `contextService`，并接收组合根注入的共享 Prompt Enhancer。
 * 不创建第二份引擎/容器；释放统一由入口在进程级调用 `disposeContextEngines()`。
 */
export interface CliPromptEnhancerService {
  enhance(request: PromptEnhanceRequest): Promise<void>;
  cancel(requestId: string): void;
  onDidEnhanceEvent: PromptEnhanceEventSource;
}

export interface CliContextService {
  getStatus(workspacePath: string): Promise<ContextStatusSnapshot>;
  refresh(workspacePath: string): Promise<ContextStatusSnapshot>;
}

export interface CliServices {
  /** 共享 Prompt Enhancer 实例；由组合根注入，CLI 不重复实现后端模型请求。 */
  readonly promptEnhancerService?: CliPromptEnhancerService;
  readonly contextService: CliContextService;
}

export interface CreateCliServicesInput {
  workspacePath: string;
  /** 项目记忆根；core 的缓存目录优先落在该目录下（缺省退回数据根）。 */
  memoryRoot?: string;
  logger?: Logger;
  /**
   * 共享实现注入点：bootstrap 自身不持有 Prompt Enhancer 的后端逻辑。
   * 缺省时服务缺席，TUI/--enhance 会给出明确的“不可用”结果而不是静默降级。
   */
  promptEnhancerService?: CliPromptEnhancerService;
  /**
   * 服务工厂已经拥有的 ContextEngine；传入即复用，不再查询 core 注册表。
   * 生命周期归调用方。
   */
  contextEngine?: ContextEngineLike;
}

/**
 * 创建 CLI/TUI 的共享服务访问器。
 *
 * ContextEngine 本身是懒建的：`getContextEngine` 第一次调用才创建实例并扫描；
 * 这里不在启动路径上触发索引，也不等待任何文件 IO。
 */
export function createCliServices(input: CreateCliServicesInput): CliServices {
  const getEngine = (): ContextEngineLike =>
    input.contextEngine ??
    getContextEngine({
      workspaceRoot: input.workspacePath,
      ...(input.memoryRoot ? { memoryRoot: input.memoryRoot } : {}),
      ...(input.logger ? { logger: input.logger } : {}),
    });

  return {
    ...(input.promptEnhancerService
      ? { promptEnhancerService: input.promptEnhancerService }
      : {}),
    contextService: {
      async getStatus(workspacePath: string): Promise<ContextStatusSnapshot> {
        return getEngine().getStatus(workspacePath);
      },
      async refresh(workspacePath: string): Promise<ContextStatusSnapshot> {
        const engine = getEngine();
        await engine.refresh(workspacePath);
        return engine.getStatus(workspacePath);
      },
    },
  };
}
