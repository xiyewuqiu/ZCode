import { createChildTraceContext, createQueryId, createTurnId } from "../../deps.js";
import type {
  ModelSelection,
  OutputStylePromptConfig,
  QueryId,
  SessionEvent,
  TraceContext,
  TraceId,
  TurnId,
  TurnState,
} from "../../deps.js";
import { parseCompactCommand, parseRewindCommand } from "../../helpers/commands.js";
import type { AgentRuntimeInternal } from "../../internal.js";
import { prepareOffPeakTurn } from "../../off-peak/runtime.js";
import type { ActiveTurnStartReservation, ExecuteTurnOptions } from "../../types.js";
import { telemetryInputOrigin, TELEMETRY_INPUT_ORIGIN_ATTRIBUTE } from "../input-intent-persistence.js";

/** 同一条命令的启动快照。后续各阶段共享原事件列表，不重新读取会话选择。 */
export interface TurnAdmission {
  readonly input: string;
  readonly attachments: TurnState["attachments"] | undefined;
  readonly options: ExecuteTurnOptions | undefined;
  readonly offPeakTurn: ReturnType<typeof prepareOffPeakTurn>;
  readonly admittedModelSelection: ModelSelection | undefined;
  readonly highspeedFallbackSelection: ModelSelection | undefined;
  readonly admittedOutputStyle: OutputStylePromptConfig | undefined;
  readonly compactInstructions: ReturnType<typeof parseCompactCommand>;
  readonly rewindCommand: ReturnType<typeof parseRewindCommand>;
  readonly turnId: TurnId;
  readonly queryId: QueryId;
  readonly displayInput: string;
  readonly inputOrigin: ReturnType<typeof telemetryInputOrigin>;
  readonly turnTraceContext: TraceContext;
  readonly traceId: TraceId;
  readonly turnStartedAtMs: number;
  readonly targetRunInputID: string;
  readonly events: SessionEvent[];
}

export function captureTurnAdmission(
  this: AgentRuntimeInternal,
  input: string,
  attachments?: TurnState["attachments"],
  options?: ExecuteTurnOptions,
  startReservation?: ActiveTurnStartReservation,
): TurnAdmission {
  // 普通 Turn 过去在异步初始化完成后才读取 Session Selection/输出样式，
  // 初始化期间发生的切模会越过 admission 边界，错误影响已经开始的 Turn。
  // 这里在任何 await 之前冻结本轮事实；后续配置变化只作用于下一轮。
  const offPeakTurn = prepareOffPeakTurn(this, options);
  options = offPeakTurn.options;
  const admittedModelSelection =
    options?.intent?.modelSelection ??
    (options && "executionSelection" in options
      ? options.executionSelection
      : this.getSessionModelSelection());
  // 加速轮期间新输入可以更新 Session 续跑选择；卡过期必须回到本轮启动时的普通模型。
  const highspeedFallbackSelection = options?.modelExecution?.selectionFallback
    ? structuredClone(
        "highspeedFallbackSelection" in options.modelExecution
          ? options.modelExecution.highspeedFallbackSelection
          : this.getSessionModelSelection(),
      )
    : undefined;
  const admittedOutputStyle = this.config.outputStyle;
  // Only an already-resolved text intent suppresses legacy slash parsing. The standalone
  // CLI also adds a sendText intent to freeze its model, before raw slash interpretation.
  const typedText =
    options?.intent?.inputSyntax === "resolved" && options.intent.kind === "sendText";
  const compactInstructions = typedText ? null : parseCompactCommand(input);
  const rewindCommand = typedText ? null : parseRewindCommand(input);
  const turnId = startReservation?.turnId ?? createTurnId();
  const queryId = options?.queryId ?? (options?.inputId as QueryId | undefined) ?? createQueryId();
  const displayInput = options?.displayInput ?? input;
  const inputOrigin = telemetryInputOrigin(options?.intent, options?.traceContext?.attributes);
  const baseTurnTraceContext =
    startReservation?.traceContext ??
    createChildTraceContext(options?.traceContext ?? this.rootTraceContext, {
      queryId,
      sessionId: this.sessionId,
      turnId,
      attributes: {
        turnNumber: this.turnNumber,
      },
    });
  const turnTraceContext = inputOrigin
    ? {
        ...baseTurnTraceContext,
        attributes: {
          ...baseTurnTraceContext.attributes,
          [TELEMETRY_INPUT_ORIGIN_ATTRIBUTE]: inputOrigin,
        },
      }
    : baseTurnTraceContext;
  const traceId = turnTraceContext.traceId;
  const turnStartedAtMs = Date.now();
  const targetRunInputID = options?.inputId ?? String(turnId);
  const events: SessionEvent[] = [];
  return {
    input,
    attachments,
    options,
    offPeakTurn,
    admittedModelSelection,
    highspeedFallbackSelection,
    admittedOutputStyle,
    compactInstructions,
    rewindCommand,
    turnId,
    queryId,
    displayInput,
    inputOrigin,
    turnTraceContext,
    traceId,
    turnStartedAtMs,
    targetRunInputID,
    events,
  };
}
