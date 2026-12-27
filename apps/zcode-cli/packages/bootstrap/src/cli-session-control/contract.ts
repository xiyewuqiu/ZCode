import type { SessionId, SessionStorePort, TraceContext } from "@zcode/contracts";
import type { CliScope, CliSessionControl } from "@zcode/session-control/contracts";
import type { ZCodeApp } from "../app/types.js";

/** 新根的最小启动参数；不接受 actor mode、permission、parentSessionId 或 subagent 配置。 */
export interface CliRootAppRequest {
  sessionId: SessionId;
  cwd: string;
  model?: string;
  /** 只对本 manager 刚通过 stable fork 创建的全新 session 使用。 */
  resume: boolean;
  traceContext?: TraceContext;
}

/** 绑定一个 workspace 的本进程根会话管理器；持久库由启动方管理，manager 消费其端口。 */
export interface CliSessionControlRuntimeOptions {
  /** 可信独立 CLI 启动范围；当前 adapter 不拥有跨进程 owner 路由。 */
  workspace: CliScope;
  sessionStore: SessionStorePort;
  /** 正整数上限：默认保留 4096 条写回执，创建或分叉时最多容纳 128 个根（含借用根和预留）。 */
  limits?: { requests?: number; roots?: number };
  /** 使用独立 CLI 配置创建 root app。不得展开 actor options 或继承其 yolo/批准。 */
  createRootApp(input: CliRootAppRequest): Promise<ZCodeApp>;
}

/** 本进程的会话控制入口。调用前必须登记调用根，关闭后不再接受新操作。 */
export interface CliSessionControlRuntime {
  readonly control: CliSessionControl;
  /** 借用启动方主根，只有已核实的新独立根可作写目标；登记不会接管其关闭责任。 */
  attachRoot(app: ZCodeApp, provenance: "new-independent-root" | "unverified-history"): void;
  /** 先封闭准入，再中断、等待落盘并关闭本 manager 创建的 roots；borrowed root 由调用方关闭。 */
  close(): Promise<void>;
}
