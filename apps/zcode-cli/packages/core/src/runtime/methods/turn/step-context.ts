import type { ToolSearchExecutionContext } from "@zcode/contracts";
import type { RuntimeMessageEntry } from "../../../agent/message-history.js";
import type { MessageId, Model, ModelToolContract, TraceContext } from "../../deps.js";
import type {
  DrainedPendingInputDiagnostics,
  RunModelTextRequestOptions,
  RuntimeModelStreamSnapshot,
} from "../../types.js";
import type { createStreamingToolCoordinator } from "../streaming-tool-coordinator.js";
import type { AssistantPersistenceAnchor } from "./stop.js";

export type ModelStepResult = "continue" | "output_continuation" | "break";

export interface ModelStepOptions {
  drainedSteerForNextRequest?: DrainedPendingInputDiagnostics;
  latestRealUserMessageIndex?: number;
  messages: RunModelTextRequestOptions["messages"];
  sourceEntries: readonly (RuntimeMessageEntry | undefined)[];
  originEntries?: readonly (readonly RuntimeMessageEntry[])[];
  requestEntries: readonly RuntimeMessageEntry[];
  tools: ModelToolContract[];
  toolSearch?: ToolSearchExecutionContext;
}

// 两条结算路径共用请求发出时的选择和持久化锚点。降级后不能用 state.model 回推旧请求。
export interface ModelStepExecution {
  readonly assistantCreatedAt: number;
  readonly assistantMessageId: MessageId;
  readonly assistantPersistenceAnchor: AssistantPersistenceAnchor;
  readonly executionContextWindow: Model["properties"]["contextWindow"];
  readonly executionModelSelection: Pick<Model, "providerId" | "modelId">;
  readonly model: Model;
  readonly modelStartedAt: number;
  readonly modelStepIndex: number;
  readonly modelTraceContext: TraceContext;
  readonly networkEventStartIndex: number;
  readonly options: ModelStepOptions;
  readonly querySource: string;
  readonly streamingToolCoordinator: ReturnType<typeof createStreamingToolCoordinator>;
}

// 网络与流回调持续更新同一份观测；失败记账、取消落库分别在原时点读取。
export interface ModelStepStream {
  latestStreamSnapshot: RuntimeModelStreamSnapshot;
  latestModelRequestId?: string;
  latestFailedModelRequestId?: string;
}
