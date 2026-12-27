import { relative } from "node:path";
import { getIndexEnablementId } from "@zcode/context-engine";
import type { Logger } from "@zcode/contracts";
import {
  isRemoteWorkspaceIdentity,
  type ContextStatusSnapshot,
  type PromptEnhanceRequest,
  type PromptEnhanceStreamEvent,
} from "@zcode/shared";
import { resolveSharedContextIndexRootDir } from "@zcode/shared/node";
import {
  getContextEngine,
  isContextIndexDisabledError,
  isContextIndexEnabledForWorkspace,
  peekContextEngine,
} from "@zcode/core";

type ContextEngineLike = ReturnType<typeof getContextEngine>;

// 未启用和已启用但没有驻留引擎时都不打开 SQLite；开关与完成代是两件事。
function idleContextIndexStatus(workspacePath: string): ContextStatusSnapshot {
  return {
    workspacePath,
    ready: false,
    readyChannels: { fts: false, symbols: false, vectors: false, graph: false },
    indexing: false,
    // 冷读没有当前进程的监听或补算队列；不能复用上一份活动快照的标志。
    vectorIndexing: false,
    watching: false,
    fileCount: 0,
    symbolCount: 0,
    lastIndexedAt: null,
    lineageCommits: 0,
    lineageIndexing: false,
    indexState: "idle",
  };
}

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
  /** v3：只读批量状态；不创建引擎、不打开 SQLite。 */
  listIndexStatuses?(
    workspacePaths: readonly string[],
    options?: { startIndexing?: boolean },
  ): Promise<ContextStatusSnapshot[]>;
}

export interface CliServices {
  /** 共享 Prompt Enhancer 实例；由组合根注入，CLI 不重复实现后端模型请求。 */
  readonly promptEnhancerService?: CliPromptEnhancerService;
  readonly contextService: CliContextService;
}

export interface CreateCliServicesInput {
  workspacePath: string;
  /** 只关联启动工作区；连接 ID 不作索引持久键。 */
  workspaceIdentity?: string;
  remoteSessionId?: string;
  /** 与 CLI 工具和 Prompt Enhancer 共享的完整索引根。 */
  contextIndexRoot?: string;
  /** @deprecated 仅保留旧调用的类型兼容；项目记忆目录不决定 TUI 索引根。 */
  memoryRoot?: string;
  logger?: Logger;
  /**
   * 共享实现注入点：bootstrap 自身不持有 Prompt Enhancer 的后端逻辑。
   * 缺省时服务缺席，TUI/--enhance 会给出明确的“不可用”结果而不是静默降级。
   */
  promptEnhancerService?: CliPromptEnhancerService;
  /**
   * 服务工厂为启动工作区持有的 ContextEngine；不得借给其他工作区，也不能绕过开关。
   * 生命周期归调用方。独立实现还须自行在异步写入前复核授权，组合根只控制借用和快照发布。
   */
  contextEngine?: ContextEngineLike;
}

/**
 * 创建 CLI/TUI 的共享服务访问器。
 *
 * 普通启动不读开关、不建引擎；只有显式注入已有引擎时才在绑定时读取它的授权代。
 */
export function createCliServices(input: CreateCliServicesInput): CliServices {
  const contextIndexRoot = resolveSharedContextIndexRootDir({
    contextIndexRoot: input.contextIndexRoot,
  });
  const { workspacePath: startupPath, contextEngine, logger } = input;
  const identity = input.workspaceIdentity?.trim() || undefined;
  const remoteSessionId = input.remoteSessionId?.trim() || undefined;
  // 只看 enabled 会让关闭前注入的实例在重新启用时复活。固定绑定时的代号，永不替旧实例续期。
  const injection = contextEngine && !isRemoteWorkspaceIdentity(startupPath.trim())
    ? { engine: contextEngine, enablementId: getIndexEnablementId(contextIndexRoot, startupPath) }
    : undefined;
  const targetFor = (workspacePath: string) => {
    // 只有无身份的本地路径可以按本机规则比较；Windows 的 relative 会折叠远端路径大小写。
    // 批读其他路径不能借启动工作区的身份或注入实例，也不能丢掉所属 Host 的连接代。
    const bound = workspacePath === startupPath || (
      !identity && !remoteSessionId && Boolean(startupPath.trim()) && relative(startupPath, workspacePath) === ""
    );
    const workspaceIdentity = bound ? identity : undefined;
    const context = { workspaceRoot: workspacePath, workspaceIdentity, remoteSessionId, contextIndexRoot, logger };
    const peek = () => peekContextEngine(context, bound ? injection : undefined);
    const snapshot = (enabled: boolean, status?: ContextStatusSnapshot): ContextStatusSnapshot => ({
      ...(status ?? idleContextIndexStatus(workspacePath)),
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      indexEnabled: enabled,
    });
    const cold = () => snapshot(isContextIndexEnabledForWorkspace(context));
    return { context, peek, snapshot, cold };
  };

  const readStatus = (workspacePath: string): ContextStatusSnapshot => {
    const { context, peek, snapshot, cold } = targetFor(workspacePath);
    const engine = peek();
    if (!engine) return cold();
    try {
      const status = engine.getStatus(workspacePath);
      // 不能把异主或换代的快照改挂到当前行；不为补状态创建替代引擎。
      const reportedIdentity = status.workspaceIdentity?.trim();
      const samePath = status.workspacePath === workspacePath || (
        !remoteSessionId && !isRemoteWorkspaceIdentity(context.workspaceIdentity ?? "") &&
        relative(status.workspacePath, workspacePath) === ""
      );
      if (!samePath || (reportedIdentity && reportedIdentity !== (context.workspaceIdentity || workspacePath))) {
        return cold();
      }
      return peek() === engine ? snapshot(true, status) : cold();
    } catch (error) {
      if (isContextIndexDisabledError(error)) return snapshot(false);
      if (peek() !== engine) return cold();
      throw error;
    }
  };

  return {
    ...(input.promptEnhancerService
      ? { promptEnhancerService: input.promptEnhancerService }
      : {}),
    contextService: {
      async getStatus(workspacePath: string): Promise<ContextStatusSnapshot> {
        return readStatus(workspacePath);
      },
      async listIndexStatuses(
        workspacePaths: readonly string[],
        _options?: { startIndexing?: boolean },
      ): Promise<ContextStatusSnapshot[]> {
        // CLI/TUI 只读批量面永远不接受 startIndexing，显式建库仍走 refresh/工具调用。
        return workspacePaths.map(readStatus);
      },
      async refresh(workspacePath: string): Promise<ContextStatusSnapshot> {
        const { context, peek, snapshot } = targetFor(workspacePath);
        let engine: ContextEngineLike | undefined;
        try {
          // 注入和普通驻留引用都经过同一准入；只有显式刷新允许在已启用时补建当前代。
          engine = peek() ?? getContextEngine(context);
          await engine.refresh(workspacePath);
        } catch (error) {
          if (isContextIndexDisabledError(error)) return snapshot(false);
          // 旧代的中断不能覆盖新状态；仍属当前代的真实错误继续向上报告。
          if (!engine || peek() === engine) throw error;
        }
        // 刷新期间可能关闭或换代；只读新的状态，不重放写命令。
        return readStatus(workspacePath);
      },
    },
  };
}
