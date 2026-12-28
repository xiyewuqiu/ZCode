import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { isLocale, type ZCodePermissionRequest } from "@zcode/shared";
import {
  commandPayloadSchemas,
  conversationTopic,
  permissionGrantCommittedReasons,
  permissionGrantMode,
  type CommandAck,
  type ConversationSnapshot,
} from "@zcode/shared/zcode-protocol-v4";
import { ConfirmDialogHost } from "@/ConfirmDialog.js";
import { PermissionDialog } from "@/PermissionDialog.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { initializeNewTaskDraft } from "@/v4/composer/newTaskDraft.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { SessionDataLayer } from "@/v4/sessionDataLayer.js";
import type { ConversationTransport } from "@/v4/transport.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";
import {
  V4ConversationContext,
  type V4ConversationContextValue,
} from "@/v4/V4ConversationContext.js";
import { V4InteractionDialogs } from "@/v4/V4InteractionDialogs.js";
import "@/styles.css";

const workspacePath = "/example";
const params = new URLSearchParams(location.search);
const requestedLocale = params.get("locale");
const scopeGate = Promise.withResolvers<void>();
document.documentElement.classList.add(
  params.get("theme") === "light" ? "theme-zai-light" : "theme-zai-dark",
);
const request: ZCodePermissionRequest = {
  type: "permission_request",
  taskId: "s",
  traceId: "trace",
  requestId: "p",
  kind: "Bash",
  title: "Bash",
  description: "Run command",
  raw: {
    command:
      params.get("command") === "long"
        ? `printf "%s" "${"long/path/".repeat(160)}COMMAND_END"`
        : "ping -c 4 www.baidu.com",
  },
  freeText: true,
  options: [
    { optionId: "allowOnce", kind: "allow_once", name: "Allow", response: { decision: "allow" } },
    {
      optionId: "allowAlways",
      kind: "allow_always",
      name: "Always allow in this project",
      response: {
        decision: "allow",
        permissionUpdates: [
          {
            type: "addRules",
            behavior: "allow",
            rules: [{ toolName: "Bash", ruleContent: "ping -c 4 www.baidu.com" }],
          },
        ],
      },
    },
    { optionId: "fullAccess", kind: "custom", name: "Full access", response: { decision: "deny" } },
    { optionId: "deny", kind: "deny", name: "Deny", response: { decision: "deny" } },
  ],
};
// 使用移动端同一审批组件、回执账本和新建草稿入口。传输替身只控制是否真的获得授权。
// 类型演进：ModelSelectionView 现要求 revision 且 providers 为只读数组
// （packages/provider/src/facades.ts:201）；空视图即 revision 0 + 无候选。
// preferredSelection 是可选的 ModelSelection（不是 null），无首选就整体省略。
const emptyModelSelectionView: Parameters<typeof initializeNewTaskDraft>[3] = {
  revision: 0,
  providers: [],
};

function createApprovalSnapshot(): ConversationSnapshot {
  const mode = params.get("current") ?? "build";
  const createdAt = Date.now();
  return {
    protocolVersion: 1,
    sessionId: "s",
    logEpoch: "approval-epoch",
    seq: 0,
    revision: 0,
    control: {
      phase: "running",
      sessionEnded: false,
      canStop: true,
      stopState: "stoppable",
      stopTargetKind: "tool",
      activeWorks: [{ kind: "primaryTurn", startedAt: createdAt }],
      lastError: null,
      apiRetry: null,
    },
    availability: {
      fork: { allowed: true },
      compact: { allowed: true },
      switchModelConfig: { allowed: true },
      setFollowupMode: { allowed: true },
      queueEdit: { allowed: true },
      sendQueuedNow: { allowed: true },
      pauseGoal: { allowed: false, reasonCode: "noGoalToPause" },
      resumeGoal: { allowed: false, reasonCode: "noGoalToResume" },
      rewindFiles: { allowed: false, reasonCode: "fileRewindUnavailable" },
    },
    inputRouting: { mode: "enqueue" },
    meta: { title: "Approval", titleSource: "default" },
    config: {
      mode,
      provider: "example",
      model: "test",
      thought: "",
      thoughtLevels: [],
      followupMode: "queue",
    },
    modelTransition: null,
    usage: {
      contextWindow: null,
      cumulative: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
    queue: { items: [], autoDrain: true },
    pendingInteractions: [
      {
        interactionId: "p",
        kind: "permission",
        anchorRowId: null,
        createdAt,
        payload: {
          kind: "permission",
          toolCallId: "bash-pwd",
          toolName: "Bash",
          summary: "Run command",
          detail: { command: "pwd" },
          options: [{ optionId: "allowOnce", label: "Allow", kind: "allowOnce" }],
          modeSwitch: mode === "guarded" ? "fullAccessOnly" : "choose",
          fullAccessOption: mode === "guarded"
            ? undefined
            : { optionId: "fullAccess", label: "Full access", kind: "custom" },
        },
      },
    ],
    pendingCommands: [],
    backgroundWorks: [],
    goal: null,
    plan: null,
    workspaceHookAdmission: null,
    rows: { window: [], totalCount: 0, firstRowId: null },
  };
}

function unexpectedRpc(): never {
  throw new Error("Permission fixture received an unexpected conversation RPC");
}

// 修复原因（2026-12-28）：审批校验的是订阅 ACK 和首帧共同建立的 owner，静态快照不能代表可写会话。
function createApprovalSession(onSent: (optionId: string) => void) {
  const initial = createApprovalSnapshot();
  const topic = conversationTopic(initial.sessionId);
  let subscriptionId: string | undefined;
  let receive: Parameters<ConversationTransport["onFrame"]>[0] | undefined;

  function publish(snapshot: ConversationSnapshot, deliveryKind: "initial" | "online") {
    if (!subscriptionId || !receive) throw new Error("Approval subscription is inactive");
    receive(
      {
        topic,
        subscriptionId,
        fromSeq: 0,
        toSeq: snapshot.seq,
        sentAt: Date.now(),
        payload: { kind: "snapshot", snapshot },
      },
      { deliveryKind },
    );
  }

  const transport: ConversationTransport = {
    onFrame(listener) {
      receive = listener;
      return () => {
        receive = undefined;
      };
    },
    async subscribe({ topic: requested }): ReturnType<ConversationTransport["subscribe"]> {
      if (requested !== topic) throw new Error("Unexpected approval topic");
      return {
        ack: { subscriptionId: "permission-approval", mode: "snapshot", logEpoch: initial.logEpoch },
      };
    },
    activate(id) {
      subscriptionId = id;
      publish(initial, "initial");
    },
    async unsubscribe(id) {
      if (subscriptionId === id) subscriptionId = undefined;
    },
    async sendCommand(command): Promise<CommandAck> {
      const live = lease.store.getState().snapshot;
      if (!live || command.sessionId !== live.sessionId || command.type !== "resolveInteraction") {
        throw new Error("Unexpected approval command");
      }
      const { interactionId, answer } = commandPayloadSchemas.resolveInteraction.parse(command.payload);
      const { optionId } = answer;
      if (!optionId || interactionId !== live.pendingInteractions[0]?.interactionId) {
        throw new Error("Unexpected approval answer");
      }
      onSent(optionId);
      const mode = permissionGrantMode(optionId);
      const saved = params.get("mismatch");
      if ((saved === "guarded" || saved === "yolo") && saved !== mode) {
        return {
          commandId: command.commandId,
          revisionAtDecision: live.revision,
          status: "failed",
          reasonCode: permissionGrantCommittedReasons[saved],
        };
      }
      const won = params.get("grant") === "won";
      const ack: CommandAck = {
        commandId: command.commandId,
        revisionAtDecision: live.revision + 1,
        status: "accepted",
        ...(won
          ? {
              result: {
                type: "resolveInteraction",
                resolvedBy: { clientId: command.clientId, optionId },
              },
            }
          : {}),
      };
      // 修复原因（2026-12-28）：先清除投影里的请求，保留同一订阅和弹窗绑定，避免迟到的 ACK 被判为过期。
      publish(
        {
          ...live,
          seq: live.seq + 1,
          revision: ack.revisionAtDecision,
          pendingInteractions: [],
          config: won && mode
            ? { ...live.config, mode, permissionGrant: { interactionId } }
            : live.config,
        },
        "online",
      );
      if (params.has("queryOnly")) {
        // 修复原因（2026-12-28）：本地命令按登记时的 workspacePath 对账，项目 ID 不是工作区键。
        pendingCommandRegistry.applyQuery(
          {
            results: [
              { key: { sessionId: command.sessionId, commandId: command.commandId }, result: ack },
            ],
          },
          workspacePath,
        );
        throw new Error("simulated lost ACK");
      }
      return ack;
    },
    // 内存传输没有分片故障和运行时重启，其他 RPC 不应出现在审批路径中。
    onAssemblyFault: () => () => undefined,
    onRuntimeRestart: () => () => undefined,
    resync: unexpectedRpc,
    queryCommands: unexpectedRpc,
    rowsRange: unexpectedRpc,
    plans: unexpectedRpc,
    workflowRunEvents: unexpectedRpc,
    workflowRuns: unexpectedRpc,
    workflowRunArtifacts: unexpectedRpc,
    workflowRunArtifactData: unexpectedRpc,
    workflowRunArtifactRead: unexpectedRpc,
    workflowRunWorkspace: unexpectedRpc,
    workflowRunNodeResult: unexpectedRpc,
    fileChanges: unexpectedRpc,
    fileRewindPreview: unexpectedRpc,
    attachmentPut: unexpectedRpc,
    attachmentRead: unexpectedRpc,
    attachmentReadRange: unexpectedRpc,
  };
  const layer = new SessionDataLayer({ transport });
  const lease = layer.acquire(initial.sessionId);
  const context: V4ConversationContextValue = { ...transport, layer };
  const canWriteSession = () =>
    !!subscriptionId && layer.projectionOwner(lease.sessionId, subscriptionId) !== null;
  return { lease, context, canWriteSession };
}

function MobileProjectApproval() {
  const scope = {
    clientNamespace: innerWidth < 600 ? "mobile" : "desktop",
    hostId: "local",
    projectId: "project-a",
  };
  const [mode, setMode] = useState<string>();
  const [sent, setSent] = useState<string[]>([]);
  const [session, setSession] = useState<ReturnType<typeof createApprovalSession> | null>(null);
  useEffect(() => {
    const current = createApprovalSession((id) => setSent((previous) => [...previous, id]));
    setSession(current);
    return () => {
      current.lease.release();
      current.context.layer.dispose();
    };
  }, []);
  const { snapshot, subscriptionId, status, projectionReady, lastError } = useConversationProjection(
    session?.lease ?? null,
  );
  if (status === "error") throw new Error(`Approval subscription failed: ${lastError}`);
  if (
    !session ||
    status !== "live" ||
    !projectionReady ||
    !subscriptionId ||
    !snapshot ||
    snapshot.sessionId !== session.lease.sessionId
  ) return null;

  const open = (projectId: string) =>
    setMode(
      initializeNewTaskDraft(
        { text: "", updatedAt: 0 },
        workspacePath,
        undefined,
        emptyModelSelectionView,
        { ...scope, projectId },
      ).draft.mode,
    );
  return (
    <V4ConversationContext.Provider value={session.context}>
      <V4InteractionDialogs
        sessionId={session.lease.sessionId}
        workspacePath={workspacePath}
        store={session.lease.store}
        subscriptionId={subscriptionId}
        canWriteSession={session.canWriteSession}
        snapshot={snapshot}
        resolveRecentScope={async () => {
          if (params.has("holdScope")) await scopeGate.promise;
          if (params.has("scopeError")) throw new Error("project.service-unavailable");
          return scope;
        }}
      />
      {params.has("holdScope") && (
        <button onClick={() => scopeGate.resolve()}>Release scope</button>
      )}
      <output data-testid="sent-options">{sent.join(",")}</output>
      {snapshot.pendingInteractions.length === 0 && (
        <>
          <button onClick={() => open("project-a")}>New A</button>
          <button onClick={() => open("project-b")}>New B</button>
          <output data-testid="draft-mode">{mode}</output>
        </>
      )}
      <ConfirmDialogHost />
    </V4ConversationContext.Provider>
  );
}

function Fixture() {
  const [response, setResponse] = useState("");
  return (
    <main className="min-h-screen bg-background text-foreground p-3">
      <PermissionDialog
        workspacePath={workspacePath}
        request={request}
        onRespond={(_id, option) => setResponse(option.optionId)}
      />
      <ConfirmDialogHost />
      <output data-testid="response">{response}</output>
    </main>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing permission fixture root");
createRoot(root).render(
  <ZCodeIntlProvider initialLocale={isLocale(requestedLocale) ? requestedLocale : "zh-CN"}>
    {params.has("grant") ? <MobileProjectApproval /> : <Fixture />}
  </ZCodeIntlProvider>,
);
