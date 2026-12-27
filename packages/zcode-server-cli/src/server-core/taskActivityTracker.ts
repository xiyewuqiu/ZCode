import type { SourceServerRunningTask } from "@zcode/shared";
import { Emitter, type Event, type IDisposable } from "@zcode/rpc";
import type {
  IZCodeAgentService,
  ZCodeAgentRuntimeLifecycleEvent,
  ZCodeAgentWorkspaceTarget,
} from "@zcode/services";
import type { ConversationTelemetryInput } from "@zcode/shared/zcode-protocol-v4";

export interface TaskActivityTracker extends IDisposable {
  readonly onDidChangeRunningTaskCount: Event<number>;
  readRunningTasks(): SourceServerRunningTask[];
}

type AgentActivitySource = Pick<
  IZCodeAgentService,
  "onAgentRuntimeLifecycle" | "onDynamicConversationTelemetryFact"
>;

interface WorkspaceActivity {
  target: ZCodeAgentWorkspaceTarget;
  activeTurns: Map<string, string | undefined>;
  generation: number;
  runtimeIdentity: string;
  telemetry: IDisposable;
}

function workspaceKey(target: ZCodeAgentWorkspaceTarget): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

export function createTaskActivityTracker(
  source: AgentActivitySource | undefined,
): TaskActivityTracker {
  const changed = new Emitter<number>();
  const workspaces = new Map<string, WorkspaceActivity>();
  let runningTaskCount = 0;
  let disposed = false;

  const publishCount = (): void => {
    const next = [...workspaces.values()].reduce(
      (total, workspace) => total + workspace.activeTurns.size,
      0,
    );
    if (next === runningTaskCount) return;
    runningTaskCount = next;
    changed.fire(next);
  };

  const removeWorkspace = (key: string, runtimeIdentity?: string): void => {
    const current = workspaces.get(key);
    if (!current || (runtimeIdentity && current.runtimeIdentity !== runtimeIdentity)) return;
    workspaces.delete(key);
    current.telemetry.dispose();
    publishCount();
  };

  const acceptFact = (key: string, turns: WorkspaceActivity["activeTurns"], fact: ConversationTelemetryInput): void => {
    // 取消订阅前已派发的回调仍能到达。同路径新 Worker 或同会话新 turn 的活动不能被旧终态抹掉。
    if (disposed || workspaces.get(key)?.activeTurns !== turns) return;
    if (fact.kind === "turn.started") {
      turns.set(fact.sessionId, fact.turnId);
    } else if (fact.kind === "turn.terminal") {
      const current = turns.get(fact.sessionId);
      if (current && fact.turnId && current !== fact.turnId) return;
      turns.delete(fact.sessionId);
    } else {
      return;
    }
    publishCount();
  };

  const acceptLifecycle = (event: ZCodeAgentRuntimeLifecycleEvent): void => {
    if (disposed) return;
    const key = event.workspaceKey || workspaceKey(event);
    if (event.state === "unavailable") {
      removeWorkspace(key, event.runtimeIdentity.identity);
      return;
    }
    const current = workspaces.get(key);
    if (current && current.generation >= event.runtimeIdentity.generation) return;
    removeWorkspace(key);
    const activeTurns = new Map<string, string | undefined>();
    const telemetry = source?.onDynamicConversationTelemetryFact(event)((fact) =>
      acceptFact(key, activeTurns, fact),
    );
    if (!telemetry) return;
    workspaces.set(key, {
      activeTurns,
      generation: event.runtimeIdentity.generation,
      target: {
        workspacePath: event.workspacePath,
        ...(event.workspaceIdentity ? { workspaceIdentity: event.workspaceIdentity } : {}),
      },
      runtimeIdentity: event.runtimeIdentity.identity,
      telemetry,
    });
  };

  const lifecycle = source?.onAgentRuntimeLifecycle?.(acceptLifecycle);
  return {
    onDidChangeRunningTaskCount: changed.event,
    readRunningTasks: () =>
      [...workspaces.values()].flatMap((workspace) =>
        [...workspace.activeTurns.keys()].map((sessionId) => ({ ...workspace.target, sessionId })),
      ),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      lifecycle?.dispose();
      for (const workspace of workspaces.values()) workspace.telemetry.dispose();
      workspaces.clear();
      runningTaskCount = 0;
      changed.dispose();
    },
  };
}
