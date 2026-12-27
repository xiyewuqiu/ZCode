import {
  SessionEventType,
  selectActiveConversationBranch,
  type SessionEvent,
  type SessionId,
  type SessionInfo,
  type SessionStorePort,
  type SubagentPort,
} from "@zcode/contracts";
import { isSubagentDispatchToolName } from "../tool/compat.js";
import type { AgentRuntime } from "../runtime/agent-runtime.js";
import type { AgentRuntimeInternal } from "../runtime/internal.js";
import {
  AgentTeamVersionConflictError,
  isAgentTeamPlaceholder,
  projectAgentTeam,
  projectAgentTeamEntries,
  registeredAgentTeamMember,
  sameAgentTeamCoordinator,
  type AgentTeamMember,
  type AgentTeamChildTasks,
  type AgentTeamCoordinator,
  type AgentTeamSnapshot,
  type HistoricalAgentTeamMember,
  type RegisteredAgentTeamMember,
  type RuntimeTaskRegistry,
} from "../runtime-task/registry.js";
import {
  hasStructuredSubagentFacts,
  type ExploreSubagentRuntimeRequest,
  type readSubagentRunMetadata,
  type SubagentRunMetadata,
} from "./runner.js";

export * from "../runtime-task/registry.js";

type HistoryStore = Pick<SessionStorePort, "getSession" | "messages">;
interface AgentTeamSources {
  readonly registry: Pick<RuntimeTaskRegistry, "all" | "get" | "hasAgentTeamConflict" | "subscribe">;
  readonly historyStore?: HistoryStore;
  coordinator(): AgentTeamCoordinator;
  children(): Iterable<AgentTeamChildTasks>;
  transcript(): ReadonlyMap<string, string>;
  readMetadata: typeof readSubagentRunMetadata;
}

type MemberExecution = Pick<ExploreSubagentRuntimeRequest, "agentId" | "sessionId" | "executionId"> & {
  readonly coordinator?: AgentTeamCoordinator;
  readonly agentType?: string;
};

/** 只持有指向现有 owner 的读取端口。不能在这里维护一份 roster，尤其不能用历史记录创建可操作任务。 */
export class RuntimeAgentTeam {
  // 只用 Pick 缩窄类型仍会把可执行端口和 sources 交给 JS 调用者；实例只发布这一个冻结读面。
  readonly reader = Object.freeze({
    snapshot: this.snapshot.bind(this),
    recoverSnapshot: this.recoverSnapshot.bind(this),
  });

  constructor(private readonly sources: AgentTeamSources) {}

  snapshot(preloaded?: ReadonlyMap<string, SubagentRunMetadata>, expectedVersion?: string): AgentTeamSnapshot {
    const coordinator = { ...this.sources.coordinator() };
    return this.project(coordinator, preloaded && historicalMembers(coordinator, preloaded), expectedVersion);
  }

  private project(
    coordinator: AgentTeamCoordinator,
    history?: ReadonlyMap<string, HistoricalAgentTeamMember | undefined>,
    expectedVersion?: string,
  ): AgentTeamSnapshot {
    const snapshot = projectAgentTeam(coordinator, this.sources.registry, this.sources.children(), history);
    if (expectedVersion !== undefined && expectedVersion !== snapshot.version) {
      throw new AgentTeamVersionConflictError(expectedVersion, snapshot.version);
    }
    return snapshot;
  }

  /** 只在生命周期边界取本成员快照，不为 token、工具进度或其它成员扫描登记表。 */
  withEventFact(event: SessionEvent): SessionEvent {
    // 事件可能是先前对象的展开副本。重新核验失败时，返回值也不能继续带着旧执行的 symbol。
    if (eventFact in event) {
      const copy: TeamEvent = { ...event };
      delete copy[eventFact];
      event = copy;
    }
    const payload = teamEventPayload(event);
    if (!payload || typeof payload.agentId !== "string") return event;
    const id = payload.agentId;
    const coordinator = this.sources.coordinator();
    const registry = this.sources.registry;
    const task = registry.get(id);
    if (!task || event.sessionId !== coordinator.sessionId) return event;
    const member = registeredAgentTeamMember(coordinator, id, task, registry);
    if (!member || !matchesEvent(payload, event.type, coordinator.branchGeneration, member)) return event;
    const snapshot = projectAgentTeamEntries(coordinator, { [id]: task }, this.sources.children(), undefined, registry);
    const fact = memberFacts(snapshot).get(id);
    if (!fact) return event;
    // gateway 补序号会展开事件；只绑定事件身份和结算状态，不保留 Runtime 句柄，不进入 JSON。
    const evidence = Object.freeze({ id: event.id, type: event.type, member: Object.freeze(member), fact });
    return Object.assign({ ...event }, { [eventFact]: evidence });
  }

  /** 在首次异步准备前固定执行来源。只捕获标量，不能展开含 prompt、回调和动态 getter 的请求。 */
  captureExecution(request: MemberExecution) {
    const coordinator = Object.freeze({ ...this.sources.coordinator() });
    const member = this.requireActiveMember({
      coordinator: request.coordinator ?? coordinator, agentId: request.agentId, agentType: request.agentType,
      sessionId: request.sessionId, executionId: request.executionId,
    });
    return Object.freeze({
      coordinator, agentId: member.agentId, agentType: member.agentType,
      sessionId: member.childSessionId, executionId: member.executionId,
    });
  }

  /** 终态仍可能有清理事件，但只能属于该执行，不能跟着相同的 agentId 串到新一轮。 */
  executionMember(request: MemberExecution): RegisteredAgentTeamMember | undefined {
    const coordinator = this.sources.coordinator();
    if (request.coordinator && !sameAgentTeamCoordinator(request.coordinator, coordinator)) return undefined;
    const member = registeredAgentTeamMember(
      coordinator,
      request.agentId,
      this.sources.registry.get(request.agentId),
      this.sources.registry,
    );
    if (!member || member.childSessionId !== request.sessionId ||
        (request.agentType !== undefined && request.agentType !== member.agentType)) return undefined;
    return member.executionId === request.executionId ? member : undefined;
  }

  activeMember(request: MemberExecution): RegisteredAgentTeamMember | undefined {
    const member = this.executionMember(request);
    return member?.status === "running" ? member : undefined;
  }

  requireActiveMember(request: MemberExecution): RegisteredAgentTeamMember {
    const member = this.activeMember(request);
    if (!member) throw new Error("Subagent execution no longer belongs to this coordinator");
    return member;
  }

  /** parked 时 child 可能再也没有事件。父登记撤销或换代必须唤醒原等待，不能等新执行结算。 */
  watchExecution(execution: ReturnType<RuntimeAgentTeam["captureExecution"]>, signal?: AbortSignal) {
    const lost = new AbortController();
    const { registry } = this.sources;
    const check = (id?: string) => {
      if (id !== undefined && id !== execution.agentId) {
        const task = registry.get(id);
        if (task?.type !== "local_agent" ||
            (task.childSessionId !== execution.sessionId && task.executionId !== execution.executionId)) return;
      }
      if (!this.activeMember(execution)) lost.abort(new Error("Subagent execution no longer belongs to this coordinator"));
    };
    check();
    const unsubscribe = lost.signal.aborted ? undefined : registry.subscribe?.(check);
    return {
      signal: signal ? AbortSignal.any([signal, lost.signal]) : lost.signal,
      dispose: () => unsubscribe?.(),
    };
  }

  async recoverSnapshot(expectedVersion?: string): Promise<AgentTeamSnapshot> {
    const coordinator = { ...this.sources.coordinator() };
    const { registry, historyStore } = this.sources;
    const transcript = this.sources.transcript();
    const indexed = new Map(transcript);
    const history = new Map<string, HistoricalAgentTeamMember | undefined>();
    if (!indexed.size) return this.project(coordinator, history, expectedVersion);
    const assertCurrent = (id?: string) => {
      if (!sameAgentTeamCoordinator(this.sources.coordinator(), coordinator) ||
          this.sources.transcript() !== transcript || transcript.size !== indexed.size ||
          (id !== undefined && transcript.get(id) !== indexed.get(id))) {
        throw new Error("Agent team scope changed during recovery");
      }
    };
    // 仅在此次 IO 期间观察原登记表。两次 get 都为空，不代表期间没有注册、结算又撤销的新一代。
    const changed = new Set<string>();
    const unsubscribe = registry.subscribe?.((id) => {
      if (id === undefined) for (const key of indexed.keys()) changed.add(key);
      else if (indexed.has(id)) changed.add(id);
    });
    try {
      let active: ActiveDelegations | undefined;
      for (const [agentId, outputFile] of indexed) {
        history.set(agentId, undefined);
        const task = registry.get(agentId);
        if (task && (!isAgentTeamPlaceholder(coordinator, agentId, task) || task.outputFile !== outputFile)) continue;
        if (!agentId.trim() || !outputFile.trim() || changed.has(agentId)) continue;
        if (historyStore && !active) active = await activeDelegations(historyStore, coordinator);
        assertCurrent(agentId);
        const anchor = active?.get(agentId);
        if (anchor === null) {
          history.delete(agentId); // 已证实只在回退分支出现，不计入当前分支缺口。
          continue;
        }
        if (active && (!anchor || anchor.outputFile !== outputFile)) continue;
        const run = await this.sources.readMetadata({ agentId, outputFile });
        assertCurrent(agentId);
        const member = historicalMember(coordinator, agentId, run);
        if (!member || (anchor && anchor.childSessionId !== member.childSessionId)) continue;
        if (historyStore) {
          const child = await historyStore.getSession(member.childSessionId);
          assertCurrent(agentId);
          if (!isPersistedTeamChild(coordinator, member.childSessionId, child)) continue;
        }
        history.set(agentId, { ...member, parentToolCallId: anchor?.parentToolCallId });
      }
      // ReadonlyMap 的 owner 仍可原地替换早先读过的路径。最后一次复验到投影之间不能有 await。
      for (const [id, path] of indexed) {
        if (transcript.get(id) !== path) throw new Error("Agent team scope changed during recovery");
        const current = registry.get(id);
        if (changed.has(id) || (current?.restoredFromRunMetadata && current.outputFile !== path)) {
          history.set(id, undefined);
        }
      }
      return this.project(coordinator, history, expectedVersion);
    } finally {
      unsubscribe?.();
    }
  }

  /** runner 写启动文件前先核对调用者；合法请求仍只走 runner 的 admission、恢复和收尾链。 */
  bind(port: SubagentPort): SubagentPort & { readonly agentTeam: RuntimeAgentTeam } {
    const scoped = <T extends { sessionId: SessionId }, O, R>(
      operation: (request: T, options?: O) => Promise<R>,
      target?: (request: T) => string,
    ) => (request: T, options?: O): Promise<R> => {
      const coordinator = this.sources.coordinator();
      if (request.sessionId !== coordinator.sessionId) {
        return Promise.reject(new Error("Subagent request belongs to another coordinator"));
      }
      // runner 续接时会重盖父与分支，必须在交给它之前验证当前归属。冷恢复失败的占位还要匹配原索引。
      if (target) {
        const id = target(request);
        const { registry } = this.sources;
        const task = registry.get(id);
        if (task?.type === "local_agent" && !registeredAgentTeamMember(coordinator, id, task, registry)) {
          const retry = isAgentTeamPlaceholder(coordinator, id, task) && task.outputFile &&
            this.sources.transcript().get(id) === task.outputFile &&
            !Object.entries(registry.all()).some(([key, entry]) =>
              registeredAgentTeamMember(coordinator, key, entry)?.childSessionId === task.childSessionId);
          if (!retry) return Promise.reject(new Error("Subagent task does not belong to the current coordinator"));
        }
      }
      return operation(request, options);
    };
    return {
      ...port,
      agentTeam: this,
      launch: scoped(port.launch),
      run: scoped(port.run),
      ...(port.start ? { start: scoped(port.start) } : {}),
      ...(port.sendMessage ? { sendMessage: scoped(port.sendMessage, (request) => request.to) } : {}),
    };
  }
}

interface DelegationAnchor {
  readonly childSessionId: string;
  readonly outputFile: string;
  readonly parentToolCallId: string;
}

// null 是明确不在活动分支，undefined 是无法唯一核实。两者不能都按“没有成员”处理。
type ActiveDelegations = Map<string, DelegationAnchor | null | undefined>;

function belongsToWorkspace(coordinator: AgentTeamCoordinator, session: SessionInfo): boolean {
  const identity = session.workspaceID?.trim();
  return !identity || identity === coordinator.workspaceIdentity;
}

export function isPersistedTeamChild(
  coordinator: AgentTeamCoordinator,
  childId: SessionId,
  child: SessionInfo | null | undefined,
): child is SessionInfo {
  return !!child && child.id === childId && childId !== coordinator.sessionId &&
    child.parentID === coordinator.sessionId && child.taskType === "subagent_child" &&
    child.time.deleted === undefined && belongsToWorkspace(coordinator, child);
}

async function activeDelegations(store: HistoryStore, coordinator: AgentTeamCoordinator): Promise<ActiveDelegations> {
  const parent = await store.getSession(coordinator.sessionId);
  if (!parent || parent.id !== coordinator.sessionId || parent.time.deleted !== undefined ||
      (parent.revert?.branchGeneration ?? 0) !== coordinator.branchGeneration ||
      !belongsToWorkspace(coordinator, parent)) throw new Error("Agent team scope changed during recovery");
  // SendMessage 的旧索引覆盖全部 transcript；不能把被 rewind 的委派重新盖上当前分支代。
  const messages = await store.messages({ sessionID: parent.id });
  const active = new Set(selectActiveConversationBranch(messages, {
    branchCutAfterMessageId: parent.revert?.branchCutAfterMessageID,
    rewindCreatedMessageId: parent.revert?.createdMessageID,
    rewindKeptMessageIds: parent.revert?.keptMessageIDs,
    rewindTargetMessageId: parent.revert?.targetMessageID,
  }));
  const anchors: ActiveDelegations = new Map();
  for (const message of messages) {
    if (message.info.sessionID !== parent.id) continue;
    for (const part of message.parts) {
      if (part.type !== "tool" || part.sessionID !== parent.id || part.messageID !== message.info.id ||
          !isSubagentDispatchToolName(part.tool) || !hasStructuredSubagentFacts(part.metadata)) continue;
      const { agentId, childSessionId, outputFile } = part.metadata;
      if (!active.has(message)) {
        if (!anchors.has(agentId)) anchors.set(agentId, null);
        continue;
      }
      const previous = anchors.get(agentId);
      if (anchors.has(agentId) && previous !== null && (!previous || previous.childSessionId !== childSessionId ||
          previous.outputFile !== outputFile || previous.parentToolCallId !== part.callID)) {
        anchors.set(agentId, undefined);
      } else {
        anchors.set(agentId, { childSessionId, outputFile, parentToolCallId: part.callID });
      }
    }
  }
  return anchors;
}

function historicalMember(
  coordinator: AgentTeamCoordinator,
  agentId: string,
  run: SubagentRunMetadata | undefined,
): HistoricalAgentTeamMember | undefined {
  const { sessionId: parentSessionId, branchGeneration } = coordinator;
  // readSubagentRunMetadata 已校验 agentId；fork 复制的 transcript 仍指向原父，不能借此认领。
  if (
    !agentId.trim() ||
    !run ||
    run.parentSessionId !== parentSessionId ||
    !run.childSessionId?.trim() ||
    run.childSessionId === parentSessionId ||
    !run.profileId?.trim() ||
    (run.resumedAt !== undefined && !Number.isFinite(run.resumedAt)) ||
    (run.completedAt !== undefined && !Number.isFinite(run.completedAt)) ||
    (run.resumedAt !== undefined && run.completedAt !== undefined && run.completedAt < run.resumedAt)
  ) return undefined;
  const status = historicalStatus(run.status);
  if (!status) return undefined;
  return {
    source: "history",
    branchGeneration,
    agentId,
    agentType: run.profileId,
    childSessionId: run.childSessionId,
    parentSessionId,
    taskId: agentId,
    status,
    resumedAt: run.resumedAt,
    completedAt: status === "lost" ? undefined : run.completedAt,
  };
}

function historicalStatus(status: SubagentRunMetadata["status"]): HistoricalAgentTeamMember["status"] | undefined {
  switch (status) {
    case "parked":
    case "running": return "lost";
    case "stopped": return "killed";
    case "completed":
    case "failed": return status;
    default: return undefined;
  }
}

function historicalMembers(
  coordinator: AgentTeamCoordinator,
  preloaded: ReadonlyMap<string, SubagentRunMetadata>,
): ReadonlyMap<string, HistoricalAgentTeamMember | undefined> {
  const history = new Map<string, HistoricalAgentTeamMember | undefined>();
  for (const [agentId, run] of preloaded) {
    history.set(agentId, historicalMember(coordinator, agentId, run));
  }
  return history;
}

/** 执行身份仅供投影校验，summary 是可公开的归属信息，不包含任何控制能力。 */
export interface AgentTeamMemberFact {
  readonly childSessionId: SessionId;
  readonly executionId?: string;
  readonly summary: {
    readonly coordinatorSessionId: SessionId;
    readonly branchGeneration: number;
    readonly taskId: string;
    readonly source: AgentTeamMember["source"];
    readonly ownedTaskCount: number;
  };
}

function memberFacts(snapshot: AgentTeamSnapshot): ReadonlyMap<string, AgentTeamMemberFact> {
  // 同一快照内 agentId 唯一；工作已按 child 和 execution 校验，不能再用裸 taskId 跨登记表去重。
  const counts = new Map<string, number>();
  for (const { owner } of snapshot.tasks) {
    if (owner.role === "member") counts.set(owner.agentId, (counts.get(owner.agentId) ?? 0) + 1);
  }
  const facts = new Map<string, AgentTeamMemberFact>();
  const ambiguous = new Set(snapshot.conflicts
    .filter((item) => item.reason === "child_registry_collision").map((item) => item.taskId));
  for (const member of snapshot.members) {
    if (ambiguous.has(member.taskId)) continue;
    facts.set(member.agentId, Object.freeze({
      childSessionId: member.childSessionId,
      executionId: member.executionId,
      summary: Object.freeze({
        coordinatorSessionId: snapshot.coordinator.sessionId,
        branchGeneration: snapshot.coordinator.branchGeneration,
        taskId: member.taskId,
        source: member.source,
        ownedTaskCount: counts.get(member.agentId) ?? 0,
      }),
    }));
  }
  return facts;
}

const eventFact = Symbol("agentTeamMemberFact");
type TeamEvent = SessionEvent & {
  [eventFact]?: {
    id: SessionEvent["id"];
    type: SessionEvent["type"];
    member: RegisteredAgentTeamMember;
    fact: AgentTeamMemberFact;
  };
};

function teamEventPayload(event: SessionEvent): Record<string, unknown> | undefined {
  if (event.type !== SessionEventType.SubagentSpawned && event.type !== SessionEventType.SubagentStopped &&
      event.type !== SessionEventType.SubagentMessage) return undefined;
  return event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
    ? event.payload as Record<string, unknown> : undefined;
}

function matchesEvent(
  payload: Record<string, unknown>,
  type: SessionEvent["type"],
  branchGeneration: number,
  task: RegisteredAgentTeamMember,
): boolean {
  if (payload.agentId !== task.taskId || (payload.taskId !== undefined && payload.taskId !== task.taskId) ||
      payload.childSessionId !== task.childSessionId || payload.executionId !== task.executionId ||
      (payload.parentSessionId !== undefined && payload.parentSessionId !== task.parentSessionId) ||
      (payload.agentType !== undefined && payload.agentType !== task.agentType) ||
      (payload.resumed !== undefined && payload.resumed !== (task.source === "resumed")) ||
      (payload.parentToolCallId !== undefined && task.parentToolCallId !== undefined &&
        payload.parentToolCallId !== task.parentToolCallId) ||
      (payload.branchGeneration !== undefined && payload.branchGeneration !== branchGeneration)) return false;
  if (type !== SessionEventType.SubagentStopped) {
    return task.status === "running" && (payload.status === undefined || payload.status === "running");
  }
  // Stop 的 registry 终态是 killed，runner 对外发 stopped；不能仅凭事件把 running 结算成成功。
  return task.status !== "running" && task.status !== "lost" &&
    payload.status === (task.status === "killed" ? "stopped" : task.status);
}

export function readAgentTeamEventFact(event: SessionEvent): AgentTeamMemberFact | undefined {
  const evidence = (event as TeamEvent)[eventFact];
  if (!evidence || evidence.id !== event.id || evidence.type !== event.type) return undefined;
  const { fact, member } = evidence;
  const payload = teamEventPayload(event);
  if (!payload || fact.summary.coordinatorSessionId !== event.sessionId) return undefined;
  return matchesEvent(payload, event.type, fact.summary.branchGeneration, member) ? fact : undefined;
}

/** 目录已按活动分支读过元数据；不再调用 recoverSnapshot 二次读文件，也不构造临时 Runtime。 */
export function readAgentTeamDirectory(
  runtime: AgentRuntime | undefined,
  parent: Pick<SessionInfo, "id" | "revert" | "directory" | "workspaceID">,
  preloaded: ReadonlyMap<string, SubagentRunMetadata>,
): ReadonlyMap<string, AgentTeamMemberFact> | undefined {
  const branchGeneration = parent.revert?.branchGeneration ?? 0;
  const workspaceIdentity = parent.workspaceID?.trim();
  const coordinator = { sessionId: parent.id, branchGeneration, workspaceIdentity: workspaceIdentity || parent.directory };
  const snapshot = runtime
    ? getRuntimeAgentTeam(runtime)?.snapshot(preloaded)
    : projectAgentTeamEntries(coordinator, {}, [], historicalMembers(coordinator, preloaded));
  if (!snapshot || snapshot.coordinator.sessionId !== parent.id ||
      snapshot.coordinator.branchGeneration !== branchGeneration ||
      (workspaceIdentity && workspaceIdentity !== snapshot.coordinator.workspaceIdentity)) return undefined;
  return memberFacts(snapshot);
}

/** 对外只开放读取；未启用或注入了另一种执行端口时不捏造团队。 */
export function getRuntimeAgentTeam(
  runtime: AgentRuntime,
): Pick<RuntimeAgentTeam, "snapshot" | "recoverSnapshot"> | undefined {
  const port = (runtime as unknown as AgentRuntimeInternal).subagentPort;
  return port && "agentTeam" in port && port.agentTeam instanceof RuntimeAgentTeam
    ? port.agentTeam.reader
    : undefined;
}
