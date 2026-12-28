import {
  SESSION_RESIDENT_OWNER_UNAVAILABLE_FAULT,
  SESSION_RESIDENT_READONLY_FAULT,
} from "@zcode/shared/session-resident";
import { resolveWorkspaceKey } from "@zcode/shared";
import type { WebServices, WebTarget } from "#src/platform/contract.js";

type Agent = WebServices["zcodeAgentService"];
type Session = NonNullable<WebTarget["session"]>;

// 修复原因（2026-12-27）：RPC 为未知方法动态生成函数。隐藏 composer 无法阻止挂载副作用，
// 不能直接代理原服务，也不能从反射、遗漏的可选方法或其他 service 拿到写入口。
const denied = () => Promise.reject(new Error("session.access.unavailable"));
const inactive = () => ({ dispose() {} });
const inactiveDynamic = () => inactive;

function restricted<T extends object>(allowed: Partial<T>): T {
  return new Proxy<T>(Object.create(null), {
    get(_target, key) {
      if (Object.hasOwn(allowed, key)) return Reflect.get(allowed, key);
      if (typeof key !== "string" || key === "then") return undefined;
      if (/^onDynamic[A-Z]/u.test(key)) return inactiveDynamic;
      if (/^on[A-Z]/u.test(key)) return inactive;
      return denied;
    },
  });
}

const reads = [
  "helloConversationV4", "initializeConversationV4", "getSessionLifecycle",
  "onDynamicConversationFrame", "onDynamicSessionLifecycle", "resyncConversationV4",
  "unsubscribeConversationV4", "conversationRowsRangeV4", "conversationPlansV4",
  "conversationWorkflowRunEventsV4", "conversationWorkflowRunsV4", "conversationWorkflowRunArtifactsV4",
  "conversationWorkflowRunArtifactDataV4", "conversationWorkflowRunArtifactReadV4",
  "conversationWorkflowRunWorkspaceV4", "conversationWorkflowRunNodeResultV4",
  "conversationFileChangesV4", "attachmentPreviewSourceV4", "attachmentReadV4",
  "conversationAttachmentReadV4", "conversationAttachmentStatV4",
] as const satisfies readonly (keyof Agent)[];

type SessionMethods = Pick<Agent, typeof reads[number] | "subscribeConversationV4" |
  "queryConversationCommandsV4" | "sendConversationCommandV4">;

/** 只转交已经过本代路由保护的方法。显式交互也没有创建、分叉、工作区设置或直连写通道。 */
export function sessionAgent(
  methods: SessionMethods,
  session: Session,
  events: Pick<Agent, "onAgentRuntimeRestarted" | "onAgentRuntimeLifecycle" | "onAgentRuntimeExited">,
  isCurrent: () => boolean,
  onReadOnly?: () => void,
): Agent {
  function narrowAccess() {
    // 拒写不是断线。先封住已捕获的回调，再通知当前页面；旧代不得改变后继的显示或授权。
    if (!isCurrent() || session.readOnly) return;
    session.readOnly = true;
    onReadOnly?.();
  }

  const workspaceKey = resolveWorkspaceKey({
    workspacePath: session.route.path,
    workspaceIdentity: session.route.workspaceIdentity,
  });
  const onRuntimeLifecycle = events.onAgentRuntimeLifecycle;
  const onRuntimeExited = events.onAgentRuntimeExited;
  const acceptsRuntimeEvent = (event: { workspaceKey: string }): boolean => {
    // 修复原因（2026-12-28）：运行时生命周期事件是 workspace 全局广播；定向页若直接透传，
    // 其他工作区或旧 attachment 的迟到回调会唤醒/撤销当前 SessionPane。事件必须同时经过本代和 workspace key 门控。
    return isCurrent() && event.workspaceKey === workspaceKey;
  };

  return restricted<Agent>({
    ...Object.fromEntries(reads.map((key) => [key, methods[key]])),
    getSessionAccess: undefined,
    takeoverSessionOwnership: undefined,
    onAgentRuntimeRestarted(listener) {
      return events.onAgentRuntimeRestarted.call(events, (event) => {
        if (acceptsRuntimeEvent(event)) listener(event);
      });
    },
    onAgentRuntimeLifecycle: onRuntimeLifecycle
      ? (listener) => onRuntimeLifecycle.call(events, (event) => {
          if (acceptsRuntimeEvent(event)) listener(event);
        })
      : undefined,
    onAgentRuntimeExited: onRuntimeExited
      ? (listener) => onRuntimeExited.call(events, (event) => {
          if (acceptsRuntimeEvent(event)) listener(event);
        })
      : undefined,
    subscribeConversationV4(params) {
      if (params.sessionId !== session.sessionId || params.retryInitialization !== undefined) return denied();
      return methods.subscribeConversationV4(params);
    },
    queryConversationCommandsV4(params) {
      if (params.commands.some((command) => command.sessionId !== session.sessionId)) return denied();
      return methods.queryConversationCommandsV4(params);
    },
    async sendConversationCommandV4(params) {
      const { sessionId, type } = params.envelope;
      if (session.readOnly || sessionId !== session.sessionId ||
          (type !== "sendText" && type !== "resolveInteraction" && type !== "stop")) return denied();
      try {
        const ack = await methods.sendConversationCommandV4(params);
          if (ack.status !== "accepted" && ack.status !== "duplicate" &&
              (ack.reasonCode === SESSION_RESIDENT_READONLY_FAULT ||
                ack.reasonCode === SESSION_RESIDENT_OWNER_UNAVAILABLE_FAULT)) narrowAccess();
        return ack;
      } catch (error) {
        if (error instanceof Error &&
            (error.message === SESSION_RESIDENT_READONLY_FAULT ||
              error.message === SESSION_RESIDENT_OWNER_UNAVAILABLE_FAULT)) narrowAccess();
        throw error;
      }
    },
  });
}

/** 任务元数据只取已核实的目标。任何未列出的服务均无法触达原 RPC，包括自动已读和广播写。 */
export function sessionServices(services: WebServices, agent: Agent, session: Session, signal: AbortSignal): WebServices {
  const { path, workspaceIdentity } = session.route;
  const allowed = {
    zcodeAgentService: agent,
    zcodeTaskService: restricted<WebServices["zcodeTaskService"]>({
      async getTaskMeta(params) {
        if (params.taskId !== session.sessionId || params.workspacePath !== path ||
            params.workspaceIdentity !== workspaceIdentity) return denied();
        signal.throwIfAborted();
        const meta = await services.zcodeTaskService.getTaskMeta({ taskId: session.sessionId, workspacePath: path, workspaceIdentity });
        signal.throwIfAborted();
        return meta;
      },
    }),
    settingService: restricted<WebServices["settingService"]>({ get: () => services.settingService.get() }),
    systemService: restricted<WebServices["systemService"]>({ info: () => services.systemService.info() }),
  } satisfies Partial<WebServices>;
  const unavailable = restricted<object>({});
  return new Proxy<WebServices>(Object.create(null), {
    get(_target, key) {
      if (Object.hasOwn(allowed, key)) return Reflect.get(allowed, key);
      return Object.hasOwn(services, key) ? unavailable : undefined;
    },
  });
}
