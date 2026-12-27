import {
  AWAIT_MEMBERS_TOOL_NAME,
  TASK_OUTPUT_TOOL_NAME,
  WORKSPACE_MUTATING_SIDE_EFFECT_SCOPES,
  type ModelToolSideEffectScope,
} from "@zcode/contracts";

/**
 * 调度器和执行器共用的工具资源描述。
 *
 * 这里故意不扩展 shared 的工具协议：并发是 CLI runtime 的执行策略，不是跨进程
 * 协议字段。工具契约已有的安全元数据足够把调用归到资源泳道。
 */
export interface ToolConcurrencyDescriptor {
  toolCallId?: string;
  toolName?: string;
  readOnly?: boolean;
  destructive?: boolean;
  concurrentSafe?: boolean;
  sideEffectScope?: ModelToolSideEffectScope;
}

export interface ToolConcurrencyResource {
  /** 同一 key 共享一个容量；不同 key 可以同时运行。 */
  key: string;
  capacity: number;
  /** 默认按工作区内的模型分桶；写锁跨模型，控制与等待操作不占子任务需要的预算。 */
  isolation?: "workspace" | "executor";
  /** 仅用于保留 parallelGroups 的静态分组边界。Agent 独占自己的资源，不计入总 Agent 数。 */
  countsTowardParallelGroupLimit: boolean;
}

const STREAM_SAFE_READ_TOOLS = new Set([
  "Read",
  "Glob",
  "Grep",
  "search_symbols",
  "trace_references",
  "read_symbol_slice",
  "get_repo_map",
  "search_git_lineage",
  "WebSearch",
  "WebFetch",
]);

const AGENT_TOOL_NAMES = new Set(["Agent", "Task"]);
// 这三种工具都声明 none，却会等另一个执行完成；占着最后一个模型槽会让被等待方无法收尾。
const JOIN_TOOL_NAMES = new Set([TASK_OUTPUT_TOOL_NAME, AWAIT_MEMBERS_TOOL_NAME, "WaitSessions"]);

const DEFAULT_MAX_CONCURRENCY = 10;

export function normalizeToolConcurrency(
  value: number | undefined,
  fallback = DEFAULT_MAX_CONCURRENCY,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

/**
 * 由工具契约元数据确定资源泳道。
 *
 * 关键约束：Agent/Task 不使用一个共享的 `agent` 计数器。每个调用拥有自己的
 * `agent:<toolCallId>` 资源，所以 30 个独立 Agent 不会因为“总 Agent 数”被粗暴
 * 截断；真正共享的 workspace/network/read 资源仍有容量和公平排队。
 */
export function resolveToolConcurrencyResource(
  descriptor: ToolConcurrencyDescriptor,
  maxConcurrency?: number,
): ToolConcurrencyResource {
  const toolName = descriptor.toolName?.trim();
  // 即使是 none/read 或 network，同一资源上声明不可并发的执行也必须独占。
  // 仅靠 scheduler 拆组拦不住另一个独立的流式 schedule。
  const exclusive = descriptor.destructive === true || descriptor.concurrentSafe === false;
  const capacity = exclusive ? 1 : normalizeToolConcurrency(maxConcurrency);
  const scope = descriptor.sideEffectScope;
  // 注册表显式声明的共享资源优先，不能凭同名工具或 readOnly 标志绕过资源隔离。
  if (scope && WORKSPACE_MUTATING_SIDE_EFFECT_SCOPES.has(scope)) {
    return {
      key: `scope:${scope}`,
      isolation: "workspace",
      capacity: 1,
      countsTowardParallelGroupLimit: true,
    };
  }

  if (scope === "network") {
    return {
      key: "scope:network",
      capacity,
      countsTowardParallelGroupLimit: true,
    };
  }

  if (isAgentToolName(toolName)) {
    return {
      key: `agent:${descriptor.toolCallId ?? toolName}`,
      isolation: "executor",
      capacity: 1,
      countsTowardParallelGroupLimit: false,
    };
  }

  // 控制与等待只竞争本地工具槽，显式写入和网络范围仍由上面的分支优先处理。
  if ((toolName && JOIN_TOOL_NAMES.has(toolName)) || scope === "session" || scope === "userInteraction") {
    return {
      key: `tool:${toolName ?? "unknown"}`,
      isolation: "executor",
      capacity,
      countsTowardParallelGroupLimit: true,
    };
  }

  const readOnly = descriptor.readOnly ?? (toolName !== undefined && STREAM_SAFE_READ_TOOLS.has(toolName));
  if (scope === "none" || (scope === undefined && readOnly)) {
    return {
      key: "scope:read",
      capacity,
      countsTowardParallelGroupLimit: true,
    };
  }

  return {
    key: `tool:${toolName ?? "unknown"}`,
    capacity,
    countsTowardParallelGroupLimit: true,
  };
}

export function isAgentToolName(toolName: string | undefined): boolean {
  return toolName !== undefined && AGENT_TOOL_NAMES.has(toolName.trim());
}
