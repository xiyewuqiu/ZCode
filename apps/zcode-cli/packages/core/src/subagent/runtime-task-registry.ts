import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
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
  agentTeamGeneration,
  agentTeamWork,
  agentTeamWorkPatch,
  isAgentTeamPlaceholder,
  projectAgentTeamEntries,
  registeredAgentTeamMember,
  sameAgentTeamCoordinator,
  type AgentTeamMember,
  type AgentTeamChildTasks,
  type AgentTeamCoordinator,
  type AgentTeamSnapshot,
  type AgentTeamTask,
  type HistoricalAgentTeamMember,
  type RegisteredAgentTeamMember,
  type RuntimeTaskRegistry,
  type RuntimeTaskSnapshot,
} from "../runtime-task/registry.js";
import {
  hasStructuredSubagentFacts,
  type ExploreSubagentRuntimeRequest,
  type readSubagentRunMetadata,
  type SubagentRunMetadata,
} from "./runner.js";

export * from "../runtime-task/registry.js";

const EXECUTION_NOT_OWNED_MESSAGE = "Subagent execution no longer belongs to this coordinator";
const RECOVERY_SCOPE_CHANGED_MESSAGE = "Agent team scope changed during recovery";

type HistoryStore = Pick<SessionStorePort, "getSession" | "messages">;
interface AgentTeamSources {
  readonly registry: Pick<RuntimeTaskRegistry, "all" | "get" | "hasAgentTeamConflict" | "subscribe" |
    "bindAgentTeamCoordinator" | "agentTeamRegistration"> & Partial<Pick<RuntimeTaskRegistry, "update">>;
  readonly historyStore?: HistoryStore;
  coordinator(): AgentTeamCoordinator;
  children(): Iterable<AgentTeamChildTasks>;
  transcript(): ReadonlyMap<string, string>;
  readMetadata: typeof readSubagentRunMetadata;
}

type MemberExecution = Pick<ExploreSubagentRuntimeRequest, "agentId" | "sessionId" | "executionId"> & {
  readonly coordinator?: AgentTeamCoordinator;
  readonly registration?: symbol;
  readonly agentType?: string;
};

export interface AgentTeamWork {
  readonly files: readonly string[];
  readonly dependsOn: readonly string[];
}

type Dependency = NonNullable<ReturnType<typeof agentTeamWork>>["dependsOn"][number];

export interface VersionedPlan {
  readonly version: string;
  readonly teamVersion: string;
  readonly complete: boolean;
  readonly tasks: readonly (AgentTeamTask & {
    readonly parked: boolean;
    readonly files: readonly string[];
    readonly dependsOn: readonly {
      readonly taskId: string;
      readonly executionId: string;
      readonly status: "stale" | "blocked" | "completed";
    }[];
    readonly blockedBy: readonly string[];
  })[];
}

export interface RuntimeAgentTeamSnapshot extends AgentTeamSnapshot {
  readonly plan: VersionedPlan;
}

function planFile(path: string): string {
  const file = posix.normalize(path.replaceAll("\\", "/"));
  // 修复原因（2026-12-27）：`C:foo` 是 Windows drive-relative 路径，虽没有 root 仍会绕过 workspace-relative 校验。
  const hasDrivePrefix = /^[A-Za-z]:/u.test(path);
  if (
    !path.trim() ||
    path.includes("\0") ||
    hasDrivePrefix ||
    win32.parse(path).root ||
    win32.parse(file).root ||
    file === "." ||
    file === ".." ||
    file.startsWith("../") ||
    file.endsWith("/")
  ) {
    throw new Error("Expected a workspace-relative file");
  }
  return file;
}

const fileKey = (file: string) => process.platform === "win32" ? file.toLowerCase() : file;

function projectPlan(snapshot: AgentTeamSnapshot, entries: Record<string, RuntimeTaskSnapshot>): VersionedPlan {
  const members = new Map(snapshot.members.map((member) => [member.taskId, member]));
  const rows = snapshot.tasks.filter((task) => task.type === "local_agent").map((task) => {
    const member = members.get(task.taskId)!;
    const entry = member.source === "history" ? undefined : entries[task.taskId];
    const generation = agentTeamGeneration(entry);
    const claim = agentTeamWork(entry);
    return { task, generation, claim, parked: member.source !== "history" && member.parked };
  });
  const generations = new Map(rows.map((row) => [row.task.taskId, row.generation]));
  const current = (dep: Dependency) => generations.get(dep.taskId) === dep.generation;
  // 只有带有效成功证据的原代才能向下游传播完成；不能让一个先结束的中间成员越过尚未完成的前置。
  const completed = new Set<string>();
  const pending = new Map<string, number>();
  const downstream = new Map<string, string[]>();
  const ready: string[] = [];
  for (const { task, claim } of rows) {
    if (task.terminalEvidence?.status !== "completed") continue;
    if (!claim?.dependsOn.length) ready.push(task.taskId);
    else {
      pending.set(task.taskId, claim.dependsOn.length);
      for (const dep of claim.dependsOn) {
        if (!current(dep)) continue;
        const children = downstream.get(dep.taskId) ?? [];
        children.push(task.taskId);
        downstream.set(dep.taskId, children);
      }
    }
  }
  for (const id of ready) {
    completed.add(id);
    for (const child of downstream.get(id) ?? []) {
      const remaining = pending.get(child)! - 1;
      pending.set(child, remaining);
      if (!remaining) ready.push(child);
    }
  }
  const tasks = rows.map(({ task, claim, parked }) => {
    const dependsOn = (claim?.dependsOn ?? []).map((dep) => Object.freeze({
      taskId: dep.taskId, executionId: dep.executionId,
      status: !current(dep) ? "stale" as const : completed.has(dep.taskId) ? "completed" as const : "blocked" as const,
    }));
    const blockedBy = dependsOn.filter((dep) => dep.status !== "completed").map((dep) => dep.taskId);
    return Object.freeze({ ...task, parked, files: claim?.files ?? Object.freeze([]),
      dependsOn: Object.freeze(dependsOn), blockedBy: Object.freeze(blockedBy) });
  });
  const facts = rows.map(({ task, generation, claim }) => JSON.stringify([task.taskId, generation, claim])).sort();
  return Object.freeze({
    version: createHash("sha256").update(JSON.stringify([snapshot.version, facts])).digest("hex"),
    teamVersion: snapshot.version, tasks: Object.freeze(tasks),
    complete: snapshot.completionEvidence.status === "completed" && completed.size === rows.length,
  });
}

/** 声明写回原 registry；团队不保存第二份 roster，历史记录也不创建可操作任务。 */
export class RuntimeAgentTeam {
  // 只用 Pick 缩窄类型仍会把可执行端口和 sources 交给 JS 调用者；实例只发布这一个冻结读面。
  readonly reader = Object.freeze({
    snapshot: this.snapshot.bind(this),
    recoverSnapshot: this.recoverSnapshot.bind(this),
  });

  constructor(private readonly sources: AgentTeamSources) {
    // 登记表必须在任何 child 产生前绑定父作用域；把作用域只放在 Team 投影里已经太晚，
    // 同 taskId + executionId 的旧句柄会在删除后重新命中下一代登记。
    this.sources.registry.bindAgentTeamCoordinator?.(sources.coordinator);
  }

  snapshot(preloaded?: ReadonlyMap<string, SubagentRunMetadata>, expectedVersion?: string): RuntimeAgentTeamSnapshot {
    const coordinator = { ...this.sources.coordinator() };
    return this.project(coordinator, preloaded && historicalMembers(coordinator, preloaded), expectedVersion);
  }

  private project(
    coordinator: AgentTeamCoordinator,
    history?: ReadonlyMap<string, HistoricalAgentTeamMember | undefined>,
    expectedVersion?: string,
  ): RuntimeAgentTeamSnapshot {
    const { registry } = this.sources;
    const entries = registry.all();
    const snapshot = projectAgentTeamEntries(coordinator, entries, this.sources.children(), history, registry);
    if (expectedVersion !== undefined && expectedVersion !== snapshot.version) {
      throw new AgentTeamVersionConflictError(expectedVersion, snapshot.version);
    }
    let plan: VersionedPlan | undefined;
    return Object.freeze({
      coordinator: snapshot.coordinator, members: snapshot.members, tasks: snapshot.tasks, conflicts: snapshot.conflicts,
      ...(history && { historyComplete: snapshot.historyComplete }),
      get version() { return snapshot.version; },
      get completionEvidence() { return snapshot.completionEvidence; },
      get plan() { return plan ??= projectPlan(snapshot, entries); },
    });
  }

  /** 协调者内部命令，不暴露给只读 reader。校验到原登记 CAS 之间不等待 IO。 */
  assignWork(execution: ReturnType<RuntimeAgentTeam["captureExecution"]>, expectedVersion: string, input: AgentTeamWork): VersionedPlan {
    const normalized = input.files.map(planFile).sort();
    const files = Object.freeze([...new Map(normalized.map((file) => [fileKey(file), file])).values()]);
    const ids = [...new Set(input.dependsOn)].sort();
    const { registry } = this.sources;
    const { taskId } = this.requireActiveMember(execution);
    const original = registry.get(taskId);
    const generation = agentTeamGeneration(original);
    if (!registry.update || !generation || !execution.registration) throw new Error("Expected an active team registration");
    const { plan, conflicts } = this.snapshot();
    if (plan.version !== expectedVersion) throw new AgentTeamVersionConflictError(expectedVersion, plan.version);
    // 修复原因（2026-12-27）：碰撞成员会从只读视图剔除，不能把暂时不可见的文件当作无人持有。
    if (conflicts.length) throw new Error("Resolve team conflicts before assigning work");
    const rows = new Map(plan.tasks.map((row) => [row.taskId, row]));
    const claimed = new Set(plan.tasks.filter((row) => row.taskId !== taskId && row.status === "running")
      .flatMap((row) => row.files.map(fileKey)));
    if (files.some((file) => claimed.has(fileKey(file)))) throw new Error("Team file already claimed by another active member");
    const seen = new Set<string>();
    const queue = [...ids];
    for (const id of queue) {
      if (id === taskId) throw new Error("Team dependency cycle");
      if (seen.has(id)) continue;
      seen.add(id);
      const row = rows.get(id);
      if (!row) throw new Error("Unknown team dependency");
      for (const dep of row.dependsOn) if (dep.status !== "stale") queue.push(dep.taskId);
    }
    const dependsOn = Object.freeze(ids.map((id) => {
      const dependency = agentTeamGeneration(registry.get(id));
      const executionId = rows.get(id)?.executionId;
      if (!dependency || !executionId) throw new Error("Unverified team dependency");
      return Object.freeze({ taskId: id, executionId, generation: dependency });
    }));
    const claim = Object.freeze({ generation, files, dependsOn });
    registry.update(taskId, (entry) => entry === original ? agentTeamWorkPatch(entry, claim) : entry);
    this.requireActiveMember(execution);
    if (agentTeamWork(registry.get(taskId)) !== claim) throw new Error("Team assignment changed");
    return this.snapshot().plan;
  }

  /** 只在生命周期边界取本成员快照，不为 token、工具进度或其它成员扫描登记表。 */
  withEventFact(input: SessionEvent): SessionEvent {
    // 修复原因（2026-12-27）：在检查 symbol 前声明内部可选凭据，避免 in 把它收窄为 unknown 后再复制。
    let event: TeamEvent = input;
    const original = event[eventFact];
    // 事件可能是先前对象的展开副本。重新核验失败时，返回值也不能继续带着旧执行的 symbol。
    if (eventFact in event) {
      const copy: TeamEvent = { ...event };
      delete copy[eventFact];
      if (!readAgentTeamEventFact(event)) return copy;
      event = copy;
    }
    const payload = teamEventPayload(event);
    if (!payload || typeof payload.agentId !== "string") return event;
    const id = payload.agentId;
    const coordinator = this.sources.coordinator();
    const registry = this.sources.registry;
    const task = registry.get(id);
    const registration = registry.agentTeamRegistration?.(id);
    if (!task || event.sessionId !== coordinator.sessionId || (original && original.registration !== registration)) return event;
    const member = registeredAgentTeamMember(coordinator, id, task, registry);
    if (!member || (event.turnId !== undefined && event.turnId !== member.parentTurnId) ||
        !matchesEvent(payload, event.type, coordinator.branchGeneration, member)) return event;
    const snapshot = projectAgentTeamEntries(coordinator, { [id]: task }, this.sources.children(), undefined, registry);
    const fact = memberFacts(snapshot).get(id);
    if (!fact) return event;
    // gateway 补序号会展开事件；只绑定事件身份和结算状态，不保留 Runtime 句柄，不进入 JSON。
    const evidence = Object.freeze({ id: event.id, type: event.type, turnId: event.turnId, registration,
      member: Object.freeze(member), fact });
    return Object.assign({ ...event }, { [eventFact]: evidence });
  }

  /** 重捕获必须先验证来件的原登记；仅复制标量，绝不通过重读同名 ID 给旧执行换发凭据。 */
  captureExecution(request: MemberExecution) {
    const coordinator = Object.freeze({ ...this.sources.coordinator() });
    const { agentId, agentType, sessionId, executionId, registration } = request;
    const member = this.requireActiveMember({
      coordinator: request.coordinator ?? coordinator, agentId, agentType, sessionId, executionId, registration,
    });
    return Object.freeze({
      coordinator, agentId: member.agentId, agentType: member.agentType,
      sessionId: member.childSessionId, executionId: member.executionId,
      registration: registration ?? this.sources.registry.agentTeamRegistration?.(member.agentId),
    });
  }

  /** 终态仍可能有清理事件，但只能属于该执行，不能跟着相同的 agentId 串到新一轮。 */
  executionMember(request: MemberExecution): RegisteredAgentTeamMember | undefined {
    const coordinator = this.sources.coordinator();
    if (request.coordinator && !sameAgentTeamCoordinator(request.coordinator, coordinator)) return undefined;
    if (request.registration !== undefined &&
        this.sources.registry.agentTeamRegistration?.(request.agentId) !== request.registration) return undefined;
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
    if (!member) throw new Error(EXECUTION_NOT_OWNED_MESSAGE);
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
      if (!this.activeMember(execution)) lost.abort(new Error(EXECUTION_NOT_OWNED_MESSAGE));
    };
    check();
    const unsubscribe = lost.signal.aborted ? undefined : registry.subscribe?.(check);
    return {
      signal: signal ? AbortSignal.any([signal, lost.signal]) : lost.signal,
      dispose: () => unsubscribe?.(),
    };
  }

  async recoverSnapshot(expectedVersion?: string): Promise<RuntimeAgentTeamSnapshot> {
    const coordinator = { ...this.sources.coordinator() };
    const { registry, historyStore } = this.sources;
    const transcript = this.sources.transcript();
    const indexed = new Map(transcript);
    const history = new Map<string, HistoricalAgentTeamMember | undefined>();
    const assertCurrent = (id?: string) => {
      if (!sameAgentTeamCoordinator(this.sources.coordinator(), coordinator) ||
          this.sources.transcript() !== transcript || transcript.size !== indexed.size ||
          (id !== undefined && transcript.get(id) !== indexed.get(id))) {
        throw new Error(RECOVERY_SCOPE_CHANGED_MESSAGE);
      }
    };
    // 仅在此次 IO 期间观察原登记表。两次 get 都为空，不代表期间没有注册、结算又撤销的新一代。
    const changed = new Set<string>();
    const unsubscribe = registry.subscribe?.((id) => {
      if (id === undefined) for (const key of indexed.keys()) changed.add(key);
      else if (indexed.has(id)) changed.add(id);
    });
    try {
      // 空索引也要查活动锚点，否则丢索引会把未核实的委派误报为空团队。
      const active = historyStore && await activeDelegations(historyStore, coordinator);
      if (active) {
        assertCurrent();
        for (const [id, anchor] of active) if (anchor !== null && !indexed.has(id)) history.set(id, undefined);
      }
      for (const [agentId, outputFile] of indexed) {
        const anchor = active?.get(agentId);
        if (anchor === null) continue;
        history.set(agentId, undefined);
        const task = registry.get(agentId);
        if (task && (!isAgentTeamPlaceholder(coordinator, agentId, task) || task.outputFile !== outputFile)) continue;
        if (!agentId.trim() || !outputFile.trim() || changed.has(agentId)) continue;
        assertCurrent(agentId);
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
        history.set(agentId, { ...member, parentToolCallId: anchor?.parentToolCallId, parentTurnId: anchor?.parentTurnId });
      }
      // ReadonlyMap 的 owner 仍可原地替换早先读过的路径。最后一次复验到投影之间不能有 await。
      for (const [id, path] of indexed) {
        if (transcript.get(id) !== path) throw new Error(RECOVERY_SCOPE_CHANGED_MESSAGE);
        if (active?.get(id) === null) continue;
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
    const { registry } = this.sources;
    const control = <Args extends unknown[], Result>(operation: (id: string, ...args: Args) => Promise<Result>) =>
      async (id: string, ...args: Args): Promise<Result | undefined> => {
        const coordinator = { ...this.sources.coordinator() };
        const member = registeredAgentTeamMember(coordinator, id, registry.get(id), registry);
        if (!member) return undefined;
        const registration = registry.agentTeamRegistration?.(id);
        const result = await operation(id, ...args);
        return this.executionMember({ ...member, sessionId: member.childSessionId, coordinator, registration })
          ? result : undefined;
      };
    // 修复原因（2026-12-28）：关闭会被同步订阅重入，也会在失败后重试。首次关闭先同步发布同一
    // Promise 并固定原成员，重入只等它，重试只核验首次对象，不把其间出现的新登记当作残留。
    let closeTargets: ReturnType<RuntimeAgentTeam["captureExecution"]>[] | undefined;
    let closePromise: Promise<void> | undefined;
    const close = () => {
      if (!closePromise) {
        const flight = Promise.withResolvers<void>();
        closePromise = flight.promise;
        void (async () => {
          if (closeTargets === undefined) {
            closeTargets = [];
            if (registry.update) {
              const coordinator = this.sources.coordinator();
              for (const [id, entry] of Object.entries(registry.all())) {
                const member = registeredAgentTeamMember(coordinator, id, entry, registry);
                if (member?.status === "running") {
                  closeTargets.push(this.captureExecution({ ...member, sessionId: member.childSessionId }));
                }
              }
            }
          }
          // 修复原因（2026-12-28）：owner 可用 undefined 拒绝，不能把拒绝原因当作关闭成功的标记。
          let closeFailure: { reason: unknown } | undefined;
          try {
            await port.close?.();
          } catch (error) {
            closeFailure = { reason: error };
          }
          const cleanupFailures: unknown[] = [];
          for (const execution of closeTargets) {
            if (!this.activeMember(execution)) continue;
            try {
              registry.update?.(execution.agentId, (current) => {
                const abandoned: RuntimeTaskSnapshot = { ...current, status: "lost" };
                for (const key of ["outputFile", "completedAt", "output", "resultText", "notified"] as const) delete abandoned[key];
                return abandoned;
              });
            } catch (error) {
              // 修复原因（2026-12-27）：一个成员的同步订阅异常不能截断其余原代清理，也不能覆盖 owner.close 的原始错误。
              cleanupFailures.push(error);
            }
          }
          if (closeFailure) {
            if (cleanupFailures.length) throw new AggregateError([closeFailure.reason, ...cleanupFailures], "Agent team close failed");
            throw closeFailure.reason;
          }
          if (cleanupFailures.length) throw new AggregateError(cleanupFailures, "Agent team member cleanup failed");
        })().then(
          () => flight.resolve(),
          (error: unknown) => {
            // 失败只清除本次 Promise，保留首次固定的成员供原 owner 重试。
            closePromise = undefined;
            flight.reject(error);
          },
        );
      }
      return closePromise;
    };
    return {
      ...port,
      agentTeam: this,
      launch: scoped(port.launch),
      run: scoped(port.run),
      ...(port.start ? { start: scoped(port.start) } : {}),
      ...(port.sendMessage ? { sendMessage: scoped(port.sendMessage, (request) => request.to) } : {}),
      ...(port.getTask && { getTask: control(port.getTask) }),
      ...(port.backgroundTask && { backgroundTask: control(port.backgroundTask) }),
      ...(port.waitForTask && { waitForTask: control(port.waitForTask) }),
      ...(port.stopTask && { stopTask: control(port.stopTask) }),
      ...(port.close && { close }),
    };
  }
}

interface DelegationAnchor {
  readonly childSessionId: string;
  readonly outputFile: string;
  readonly parentToolCallId: string;
  readonly parentTurnId?: SessionEvent["turnId"];
}

// null 是明确不在活动分支，undefined 是无法唯一核实。两者不能都按“没有成员”处理。
type ActiveDelegations = Map<string, DelegationAnchor | null | undefined>;

function workspaceOf(session: Pick<SessionInfo, "workspaceID" | "path" | "directory">): string {
  return session.workspaceID?.trim() || session.path || session.directory;
}

function belongsToWorkspace(coordinator: AgentTeamCoordinator, session: SessionInfo): boolean {
  return workspaceOf(session) === coordinator.workspaceIdentity;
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
      !belongsToWorkspace(coordinator, parent)) throw new Error(RECOVERY_SCOPE_CHANGED_MESSAGE);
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
      const parentTurnId = message.info.anchor?.turnId;
      if (message.info.role !== "assistant" || (part.state.status !== "completed" && part.state.status !== "error") ||
          !part.callID.trim() || (anchors.has(agentId) && previous !== null && (!previous ||
          previous.childSessionId !== childSessionId || previous.outputFile !== outputFile ||
          previous.parentToolCallId !== part.callID || previous.parentTurnId !== parentTurnId))) {
        anchors.set(agentId, undefined);
      } else {
        anchors.set(agentId, { childSessionId, outputFile, parentToolCallId: part.callID, parentTurnId });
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
    turnId?: SessionEvent["turnId"];
    registration?: symbol;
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
  if (!evidence || evidence.id !== event.id || evidence.type !== event.type || evidence.turnId !== event.turnId) return undefined;
  const { fact, member } = evidence;
  const payload = teamEventPayload(event);
  if (!payload || fact.summary.coordinatorSessionId !== event.sessionId) return undefined;
  return matchesEvent(payload, event.type, fact.summary.branchGeneration, member) ? fact : undefined;
}

/** 目录已按活动分支读过元数据；不再调用 recoverSnapshot 二次读文件，也不构造临时 Runtime。 */
export function readAgentTeamDirectory(
  runtime: AgentRuntime | undefined,
  parent: Pick<SessionInfo, "id" | "revert" | "directory" | "path" | "workspaceID">,
  preloaded: ReadonlyMap<string, SubagentRunMetadata>,
): ReadonlyMap<string, AgentTeamMemberFact> | undefined {
  const branchGeneration = parent.revert?.branchGeneration ?? 0;
  const workspaceIdentity = workspaceOf(parent);
  const coordinator = { sessionId: parent.id, branchGeneration, workspaceIdentity };
  const snapshot = runtime
    ? getRuntimeAgentTeam(runtime)?.snapshot(preloaded)
    : projectAgentTeamEntries(coordinator, {}, [], historicalMembers(coordinator, preloaded));
  if (!snapshot || snapshot.coordinator.sessionId !== parent.id ||
      snapshot.coordinator.branchGeneration !== branchGeneration ||
      workspaceIdentity !== snapshot.coordinator.workspaceIdentity) return undefined;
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
