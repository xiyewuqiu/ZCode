import { PLUGIN_DISCOVERY_INPUT } from "@zcode/contracts";
import { ACTIVE_PROJECT_MEMORY_RETRIEVAL_BRANCH } from "../../../memory/project-memory-retrieval-branch.js";
import type { MessageId, Model, TurnMachineImpl } from "../../deps.js";
import { startProjectMemoryRecallPrefetch } from "../../helpers/project-memory-recall.js";
import type { AgentRuntimeInternal } from "../../internal.js";
import type { ActiveTurnSteeringState } from "../../types.js";
import type { AdmittedModel } from "../model/creation.js";
import type { RegularTurnLoopState } from "../turn-loop-state.js";
import type { TurnAdmission } from "./admission.js";

export function prepareRegularTurnLoop(
  this: AgentRuntimeInternal,
  admission: TurnAdmission,
  creation: AdmittedModel,
  context: {
    activeTurn: ActiveTurnSteeringState;
    submissionModel: Model | undefined;
    turnAbortSignal: AbortSignal;
    turnMachine: TurnMachineImpl;
    userMessageId: MessageId;
    userPromptHookContext: RegularTurnLoopState["userPromptHookContext"];
  },
): RegularTurnLoopState {
  const {
    admittedOutputStyle,
    displayInput,
    events,
    highspeedFallbackSelection,
    input,
    options,
    traceId,
    turnId,
    turnTraceContext,
  } = admission;
  const {
    admittedModel,
    creationFallback,
    effectiveExecutionSelection,
    effectiveRequestDependencies,
  } = creation;
  const {
    activeTurn,
    submissionModel,
    turnAbortSignal,
    turnMachine,
    userMessageId,
    userPromptHookContext,
  } = context;
  this.messageHistory.setCacheMiss();
  const loopModel = submissionModel ?? admittedModel;
  if (!loopModel) {
    throw new Error("Turn model was not created before execution");
  }
  startProjectMemoryRecallPrefetch(
    this,
    {
      model: loopModel,
      traceContext: turnTraceContext,
      turnAbortSignal,
    },
    ACTIVE_PROJECT_MEMORY_RETRIEVAL_BRANCH,
  );
  return {
    activeTurn,
    ...(options?.automationId ? { automationId: options.automationId } : {}),
    // 闲时派发轮的身份进入 loop state，供工具执行边界 deny OffPeakCreate。
    ...(options?.offPeakTaskId ? { offPeakTaskId: options.offPeakTaskId } : {}),
    ...(options?.offPeakExecutionId
      ? { offPeakExecutionId: options.offPeakExecutionId }
      : {}),
    anomalyWarningsInjected: 0,
    backgroundSubagentResultConsumed: options?.backgroundSubagentResultConsumed === true,
    workflowResultConsumed: options?.workflowResultConsumed === true,
    completedRealToolResultBatch: false,
    normalInputPreparationPending: "turn_input",
    // 只解析真实持久化输入一次，不把命令展开或 model-only 续跑当作用户引用。
    pluginReferenceInput:
      options?.inputVisibility === "model-only" ? undefined : displayInput,
    ...(userPromptHookContext ? { userPromptHookContext } : {}),
    currentUserMessageId: userMessageId,
    events,
    input,
    ...(options?.inputId ? { inputId: options.inputId } : {}),
    modelResponse: "",
    model: loopModel,
    ...(options?.modelExecution?.selectionScope === "execution"
      ? { modelSelectionScope: "execution" as const }
      : {}),
    // 加速卡回退仅使用启动时快照，不随随后接纳的用户选择变化。
    ...(!creationFallback && options?.modelExecution?.selectionFallback
      ? {
          selectionFallback: options.modelExecution.selectionFallback,
          highspeedFallbackSelection,
        }
      : {}),
    ...(options?.modelExecution?.subagents && effectiveExecutionSelection
      ? {
          subagentModelOverride: {
            selection: effectiveExecutionSelection,
            requestDependencies: effectiveRequestDependencies,
            background: options.modelExecution.subagents.background,
          },
        }
      : {}),
    modelStepCount: 0,
    historyRoundCount: 0,
    reactiveCompactAttemptedInCurrentModelStep: false,
    repeatedToolCallSignature: undefined,
    repeatedToolCallStreakCount: 0,
    stopHookContinuationCount: 0,
    streamRecoveryRetryCount: 0,
    tokenCount: 0,
    toolCallCount: 0,
    turnRequestState: {
      // Turn 只借一次 canonical 成员集合，之后由显式 commit 推进；entry 本身
      // 遵循 MessageHistory 的不可变约定。
      entries: [...this.messageHistory.borrowReadOnlyRuntimeEntries()],
      outputTokenContinuationCount: 0,
    },
    pluginDiscoveryUi: options?.intent?.[PLUGIN_DISCOVERY_INPUT] === true,
    toolDisallowlist: options?.toolDisallowlist,
    traceId,
    turnAbortSignal,
    turnId,
    turnMachine,
    turnOutputStyle: admittedOutputStyle,
    turnTraceContext,
    userMessageId,
  };
}
