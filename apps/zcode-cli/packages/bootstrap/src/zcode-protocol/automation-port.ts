import {
  AutomationCreateLimitError,
  hasRelativeDelayMinutes,
  isAutomationCreateLimitError,
  type AutomationPort,
  type CronAutomation,
} from "@zcode/contracts";
import {
  parseModelPickerValue,
  zcodeAutomationCheckTaskBindingResultSchema,
  zcodeAutomationCreateResultSchema,
  zcodeAutomationDeleteResultSchema,
  zcodeAutomationListResultSchema,
  zcodeAutomationPauseResultSchema,
  zcodeAutomationUpdateResultSchema,
  zcodeProtocolMethods,
  type ZCodeAutomationProtocol,
} from "@zcode/shared";
import {
  ProtocolRequestError,
  type ZCodeProtocolAgentServerContext,
  type ZCodeProtocolSessionRecord,
} from "./server-types.js";

export const AUTOMATION_CREATE_FROM_AUTOMATION_RUN_ERROR =
  "Cannot create a scheduled task while running a scheduled task.";

export const AUTOMATION_CREATE_IN_BOUND_SESSION_ERROR =
  "Cannot create a scheduled task inside a session that already belongs to a scheduled task. " +
  "Ask the user to start a new chat to create another scheduled task.";

export const AUTOMATION_CREATE_BOUND_SESSION_CHECK_ERROR =
  "Cannot verify whether this session belongs to a scheduled task. Try again later.";

/** 为当前会话创建反向自动化端口。共享连接的每个请求都须携带归属会话的工作区。 */
export function createProtocolAutomationPort(
  context: ZCodeProtocolAgentServerContext,
  // 修复原因：仅凭工具上下文查表会漏掉归属记录，导致创建时丢失会话权限或思考等级。
  resolveOwnSession?: () => ZCodeProtocolSessionRecord | undefined,
): AutomationPort {
  // 共享连接不能借用首个工作区；包括只有 automationId 或空参数的列表请求。
  const requestClient: typeof context.requestClient = (...args) => {
    if (!context.sessionWorkspaceRoutingEnabled) return context.requestClient(...args);
    const workspace = resolveOwnSession?.()?.workspace;
    if (!workspace) throw new Error("Session workspace is unavailable");
    const [method, params, schema, ...options] = args;
    return context.requestClient(method, { ...(params as object), workspace }, schema, ...options);
  };
  return {
    async create(input, createContext) {
      const activeSession =
        resolveOwnSession?.() ??
        (createContext?.sessionId ? context.sessions.get(createContext.sessionId) : undefined);
      if (activeSession?.activeAutomationId?.trim()) {
        // 当前输入已由自动化派发，禁止递归创建任务。
        throw new Error(AUTOMATION_CREATE_FROM_AUTOMATION_RUN_ERROR);
      }
      // 修复原因：绑定会话里的普通交互输入不一定带 automationId，仍须在入口核验任务归属。
      // 优先查询绑定是否存在，避免无关历史任务的展示字段异常阻断当前检查。
      const ownSessionId = createContext?.sessionId ?? activeSession?.app.sessionId;
      if (ownSessionId) {
        let bound: boolean;
        try {
          try {
            const result = await requestClient(
              zcodeProtocolMethods.automationCheckTaskBinding,
              { targetTaskId: ownSessionId },
              zcodeAutomationCheckTaskBindingResultSchema,
            );
            bound = result.bound;
          } catch (error) {
            if (!(error instanceof ProtocolRequestError && error.code === -32601)) {
              throw error;
            }
          // 只有旧 Host 明确返回方法不存在时才改查列表。传输或数据库故障不能视为未绑定。
            const legacyResult = await requestClient(
              zcodeProtocolMethods.automationList,
              {},
              zcodeAutomationListResultSchema,
            );
            bound = legacyResult.automations.some(
              (automation) => automation.targetTaskId === ownSessionId,
            );
          }
        } catch (error) {
          context.logger?.warn("Failed to check bound automations before CronCreate", {
            errorMessage: error instanceof Error ? error.message : String(error),
            event: "automation.create.bound_session_check.failed",
            sessionId: ownSessionId,
          });
          // 无法核验归属时拒绝创建。
          throw new Error(AUTOMATION_CREATE_BOUND_SESSION_CHECK_ERROR);
        }
        if (bound) {
          throw new Error(AUTOMATION_CREATE_IN_BOUND_SESSION_ERROR);
        }
      }
      // 优先读取会话模型选择和权限；没有会话选型时才尝试解析工具上下文里的模型。
      const runtimeModelSelection =
        activeSession?.app.runtime.getSessionModelSelection() ??
        (() => {
          try {
            return createContext?.model ? parseModelPickerValue(createContext.model) : undefined;
          } catch {
            return undefined;
          }
        })();
      const runtimeMode = activeSession?.app.getMode();
      const hasIntervalCarrier = input.intervalUnit !== undefined && input.interval !== undefined;
      let result;
      try {
        result = await requestClient(
          zcodeProtocolMethods.automationCreate,
          {
            // 修复原因：省略 delayMinutes 不等于相对任务，否则普通 cron 会误变为一次性任务。
            // 相对时间由服务端按真实时钟换算，cronExpr 仅满足兼容协议。
            cronExpr: input.cron ?? "* * * * *",
            ...(hasRelativeDelayMinutes(input) ? { relativeDelayMinutes: input.delayMinutes } : {}),
            prompt: input.prompt,
            title: input.title,
            recurring: hasRelativeDelayMinutes(input)
              ? false
              : hasIntervalCarrier
                ? true
                : (input.recurring ?? true),
            ...(runtimeModelSelection ? { modelSelection: runtimeModelSelection } : {}),
            ...(runtimeMode ? { mode: runtimeMode } : {}),
            ...(createContext?.sessionId ? { targetTaskId: createContext.sessionId } : {}),
            ...(activeSession?.activeBotDeliveryTarget
              ? { botDeliveryTarget: activeSession.activeBotDeliveryTarget }
              : {}),
            ...(hasIntervalCarrier
              ? {
                  // 新建 carrier 不透传有限上限；create 协议没有 maxRuns=null 清除语义。
                  intervalUnit: input.intervalUnit,
                  interval: input.interval,
                }
              : input.maxRuns !== undefined
                ? { maxRuns: input.maxRuns }
                : {}),
          },
          zcodeAutomationCreateResultSchema,
        );
      } catch (error) {
        if (!isAutomationCreateLimitError(error)) throw error;
        // 修复原因：普通错误中的删除建议曾触发反复删建。转换为领域错误，让 Core 终止本轮恢复。
        throw new AutomationCreateLimitError(
          error instanceof Error ? error.message : String(error),
          error,
        );
      }
      const automation = toCronAutomation(result.automation);
      const title = automation.title.trim();
      if (activeSession && title.length > 0) {
        try {
          // 修复原因：迟到的自动标题会覆盖任务名。创建成功后尽力设为自定义标题，失败不回滚任务。
          await activeSession.app.setCustomSessionTitle({
            title,
            traceContext: activeSession.traceContext,
          });
        } catch (error) {
          context.logger?.warn("Failed to freeze session title after CronCreate", {
            errorMessage: error instanceof Error ? error.message : String(error),
            event: "automation.session_title_freeze.failed",
            sessionId: createContext?.sessionId,
          });
        }
      }
      return automation;
    },
    async update(input) {
      const hasIntervalCarrier = input.intervalUnit !== undefined && input.interval !== undefined;
      const result = await requestClient(
        zcodeProtocolMethods.automationUpdate,
        {
          automationId: input.id,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.cron !== undefined ? { cronExpr: input.cron } : {}),
          ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
          ...(hasIntervalCarrier
            ? {
                // 修复原因：只更新间隔会保留一次性标记；同时改为循环并清除旧次数上限。
                recurring: true,
                maxRuns: null,
                intervalUnit: input.intervalUnit,
                interval: input.interval,
              }
            : {
                ...(input.recurring !== undefined ? { recurring: input.recurring } : {}),
                ...(input.maxRuns !== undefined ? { maxRuns: input.maxRuns } : {}),
              }),
        },
        zcodeAutomationUpdateResultSchema,
      );
      return toCronAutomation(result.automation);
    },
    async list() {
      const result = await requestClient(
        zcodeProtocolMethods.automationList,
        {},
        zcodeAutomationListResultSchema,
      );
      return result.automations.map(toCronAutomation);
    },
    async delete(input) {
      const result = await requestClient(
        zcodeProtocolMethods.automationDelete,
        { automationId: input.id },
        zcodeAutomationDeleteResultSchema,
      );
      return result.deleted;
    },
    async pause(input) {
      // 目标 id 由 core 执行器从 loop automationId 注入，这里只透传给 Host 做条件暂停；
      // 旧 Host 不认识 automation/pause 时返回 -32601，直接作为工具错误冒泡，不做兜底。
      const result = await requestClient(
        zcodeProtocolMethods.automationPause,
        { automationId: input.id },
        zcodeAutomationPauseResultSchema,
      );
      return result.paused;
    },
  };
}

function normalizeCronAutomationMode(
  mode: ZCodeAutomationProtocol["mode"],
): CronAutomation["mode"] {
  switch (mode) {
    case undefined:
      return undefined;
    case "plan":
    case "edit":
    case "guarded":
    case "yolo":
    case "build":
      return mode;
    case "dontAsk":
    case "bypassPermissions":
      return "yolo";
    // 修复原因（2026-12-21）：以下兼容模式不代表全量放行。映射为 yolo 会扩大无人值守执行权限，
    // 因此按 build 处理，区别于显式绕过权限的模式。
    case "default":
    case "auto":
    case "acceptEdits":
    case "autoEdit":
      return "build";
    default: {
      const exhaustiveMode: never = mode;
      return exhaustiveMode;
    }
  }
}

function toCronAutomation(input: ZCodeAutomationProtocol): CronAutomation {
  return {
    automationId: input.automationId,
    title: input.title,
    cronExpr: input.cronExpr,
    prompt: input.prompt,
    enabled: input.enabled,
    lifecycleStatus: input.lifecycleStatus,
    nextRunAt: input.nextRunAt,
    lastRunAt: input.lastRunAt,
    runCount: input.runCount,
    recurring: input.recurring,
    maxRuns: input.maxRuns,
    modelSelection: input.modelSelection,
    // 显式按既有 session 权限语义降级，协议以后新增 mode 时由穷尽检查强制同步处理。
    mode: normalizeCronAutomationMode(input.mode),
    // 透传权威 scheduleRule；会话卡片必须读到本字段才能展示 cron 无法表达的真实间隔
    // （如每50小时、每40天），否则只能从兼容 cronExpr 推断出「每小时的第00分」等错误展示。
    scheduleRule: input.scheduleRule,
  };
}
