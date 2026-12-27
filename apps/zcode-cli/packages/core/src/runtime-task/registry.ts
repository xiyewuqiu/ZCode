import { createHash, randomUUID } from "node:crypto";
import type {
  ModelUsage,
  SessionId,
  SubagentTaskSnapshot,
  TraceContext,
  TurnId,
} from "@zcode/contracts";
import type { AgentOutput } from "@zcode/contracts";

// local_dynamic_workflow 与 local_workflow 刻意分开：后者是 legacy `Workflow` 工具（不可取消），
// 前者是 workflow run（经 DynamicWorkflowRunPort.cancel 可取消）。合成一个类型，取消分派就无法区分。
export type RuntimeTaskType =
  | "local_agent"
  | "local_bash"
  | "local_workflow"
  | "local_dynamic_workflow"
  | "monitor_mcp";

export interface RuntimeTaskUsageSnapshot {
  durationMs?: number;
  modelUsage?: ModelUsage;
  toolUseCount?: number;
  totalTokens?: number;
}

/** SendMessage 交给运行中 agent 的消息；只交付 message，summary 只用于 UI 预览，不在这里。 */
export interface RuntimeTaskMessage {
  id: string;
  message: string;
  traceContext?: TraceContext;
}

export interface RuntimeTaskMessageSink {
  /**
   * steered：投递进正在跑的一轮；new_turn：agent parked，消息作为新的一轮放进 child 命令队列。
   * 抛错表示这次运行接不了这条消息，runner 返回失败，不排队（07-subagent.md「SendMessage 当前范围」）。
   */
  send(message: RuntimeTaskMessage): Promise<"steered" | "new_turn">;
}

export interface SubagentRunningToolActivity {
  toolCallId: string;
  toolName: string;
  startedAt: number;
  /** Bash 命令、Read 路径等一行摘要；只给模型判断用，有长度上限。 */
  summary?: string;
}

/** 后台 Agent 的进展事实（subagent/background-stall.ts 写，停滞提醒与 TaskOutput 读）。 */
export interface SubagentActivitySnapshot {
  lastProgressAt: number;
  runningTools: SubagentRunningToolActivity[];
  /** child 正在等用户审批；此时无进展是在等人，不提醒主代理。由 pendingPermissionToolCallIds 派生。 */
  waitingForPermission: boolean;
  /**
   * 还在等审批的工具调用。并行工具组里可能同时有多个审批挂起，一个结束不代表全部结束
   * （!3563 评审 SG-02）；缺省按空处理（旧快照）。
   */
  pendingPermissionToolCallIds?: string[];
  /**
   * 已经结束的审批（requestId）与工具调用（toolCallId），各保留最近 64 个。审批请求的发布可能
   * 晚于超时、取消后的 Resolved / ToolCallError 到达，迟到的 PermissionRequested 不能把已结束的
   * 审批重新挂起（!3563 评审第四轮 CR-01）。
   */
  endedPermissionRequestIds?: string[];
  endedToolCallIds?: string[];
}

export interface RuntimeTaskSnapshot extends SubagentTaskSnapshot {
  /** local_agent 的进展事实；只在有 child 事件后出现。 */
  activity?: SubagentActivitySnapshot;
  /** 内存执行归属；重启不会恢复闲时后台任务。 */
  offPeakExecutionId?: string;
  offPeakCancelled?: boolean;
  /** task 注册时所属 active conversation branch；用于迟到 completion fencing。 */
  branchGeneration?: number;
  /** local_bash 登记时的命令原文；compaction 补回运行中的后台命令时用。 */
  command?: string;
  exitCode?: number;
  type: RuntimeTaskType;
  isBackgrounded?: boolean;
  messageSink?: RuntimeTaskMessageSink;
  output?: AgentOutput;
  parentSessionId?: SessionId;
  prompt?: string;
  /**
   * 占位快照：SendMessage 冷恢复失败后，runner 把按 metadata.json 重建的终态快照写回登记表
   * （subagent/runner.ts 的 settleSubagentSetupFailure），之后的 SendMessage 还要读它。它不是本 runtime
   * 实例启动或恢复的任务，这个实例没有任何关于它的事件。按任务记录判断「本实例有没有活事实」的地方必须
   * 排除它（AgentRuntime.hasRuntimeTask）。
   */
  restoredFromRunMetadata?: true;
  /**
   * workflow run 产物的序列化文本。TaskOutput 的投影只读得到 registry 条目（dwf 从不写
   * outputFile），所以产物必须在终态更新时就存到条目上。
   */
  resultText?: string;
  /**
   * 是谁请求停止这个任务（"user" = GUI / 后台面板，"model" = TaskStop）。dwf 停止分支在调
   * 端口 cancel 之前写下它；终态通知稍后由 waiter 结算时读它。重臂（resume 新生命）随结算面复位。
   */
  stopInitiator?: "user" | "model";
  taskType?: RuntimeTaskType;
  traceContext?: TraceContext;
  turnId?: TurnId;
  usage?: RuntimeTaskUsageSnapshot;
}

export interface RuntimeTaskRegistry {
  subscribe?(listener: (taskId?: string) => void): () => void;
  setOffPeakExecutionId?(executionId: string | undefined): void;
  all(): Record<string, RuntimeTaskSnapshot>;
  get(id: string): RuntimeTaskSnapshot | undefined;
  /** 默认 Runtime 在首次派发前绑定；仅登记时读取，不能在投影时给旧任务重盖当前作用域。 */
  bindAgentTeamCoordinator?(coordinator: () => AgentTeamCoordinator): void;
  agentTeamRegistration?(id: string): symbol | undefined;
  /** 单成员热读可复用登记表派生的冲突判据；没有优化端口时按全量快照判定。 */
  hasAgentTeamConflict?(coordinator: AgentTeamCoordinator, id: string): boolean;
  /** 只有登记能切换委派执行（含准备失败回滚）；旧代的两类等待均以 undefined 释放。 */
  /** 返回本次发布前固定的凭据；同步订阅可在返回前换代。续接原件必须来自本次准备。 */
  register(task: RuntimeTaskSnapshot, resumeFrom?: RuntimeTaskSnapshot): symbol | void;
  remove(id: string): void;
  /**
   * 把运行中的任务标为后台；任务不存在或已结束时返回 false。
   * 返回 true 时必须在本次调用内同步唤醒 `waitForBackgroundRequest` 的等待者：立即发送时 executor
   * 判为 wait 后等 Agent handler 返回，handler 靠这次唤醒在几个微任务内返回 `async_launched`；
   * 改成稍后唤醒，立即发送会一直等到 child 结束。
   */
  requestBackground(id: string): boolean;
  setActiveBranchGeneration?(generation: number): void;
  update(
    id: string,
    patcher: (task: RuntimeTaskSnapshot) => RuntimeTaskSnapshot,
  ): RuntimeTaskSnapshot | undefined;
  waitForBackgroundRequest(
    id: string,
    options?: { signal?: AbortSignal },
  ): Promise<RuntimeTaskSnapshot | undefined>;
  isActiveBranch?(task: RuntimeTaskSnapshot): boolean;
  waitForTerminal(
    id: string,
    options?: { signal?: AbortSignal; activeBranchOnly?: boolean },
  ): Promise<RuntimeTaskSnapshot | undefined>;
}

export interface AgentTeamCoordinator {
  readonly sessionId: SessionId;
  readonly branchGeneration: number;
  readonly workspaceIdentity: string;
  readonly remoteSessionId?: string;
}

export function sameAgentTeamCoordinator(a: AgentTeamCoordinator, b: AgentTeamCoordinator): boolean {
  return a.sessionId === b.sessionId && a.branchGeneration === b.branchGeneration &&
    a.workspaceIdentity === b.workspaceIdentity && a.remoteSessionId === b.remoteSessionId;
}

interface AgentTeamRelationship {
  /** 归属父分支；child 登记表有独立的分支代。 */
  readonly branchGeneration: number;
  readonly parentSessionId: SessionId;
  readonly childSessionId: SessionId;
  readonly agentId: string;
  readonly agentType: string;
  readonly taskId: string;
  readonly parentToolCallId?: string;
  readonly parentTurnId?: TurnId;
}

export interface RegisteredAgentTeamMember extends AgentTeamRelationship {
  readonly source: "spawned" | "resumed";
  readonly executionId: string;
  readonly status: RuntimeTaskSnapshot["status"];
  readonly isBackgrounded: boolean;
  readonly parked: boolean;
  readonly waitingForPermission: boolean;
}

export interface HistoricalAgentTeamMember extends AgentTeamRelationship {
  readonly source: "history";
  readonly status: Exclude<RuntimeTaskSnapshot["status"], "running">;
  readonly executionId?: never;
  readonly completedAt?: number;
  readonly resumedAt?: number;
}

export type AgentTeamMember = RegisteredAgentTeamMember | HistoricalAgentTeamMember;

type TeamTaskStatus = RuntimeTaskSnapshot["status"];

export interface AgentTeamTask {
  /** 父、子登记表中可以有同名任务；工作自己的执行代也不能被 owner 的委派执行代替代。 */
  readonly registrySessionId: SessionId;
  readonly branchGeneration: number;
  readonly executionId?: string;
  /** 无独立执行号的工作（如 Bash）也要区分同名重登。历史文件没有起始时间时不猜测。 */
  readonly startedAt?: number;
  readonly taskId: string;
  readonly type: RuntimeTaskType;
  readonly status: TeamTaskStatus;
  readonly terminalEvidence?: {
    readonly source: "registry" | "metadata";
    readonly status: Exclude<TeamTaskStatus, "running" | "lost">;
    readonly completedAt?: number;
  };
  readonly owner:
    | { readonly role: "coordinator"; readonly sessionId: SessionId }
    | {
        readonly role: "member";
        readonly sessionId: SessionId;
        readonly agentId: string;
        readonly executionId?: string;
      };
}

interface AgentTeamConflict {
  readonly taskId: string;
  readonly reason: "member_collision" | "history_unverified" | "child_registry_collision" | "invalid_task_time";
}

export interface AgentTeamCompletionEvidence {
  readonly version: string;
  readonly status: "empty" | "incomplete" | "running" | "unsuccessful" | "completed";
  readonly completed: number;
  readonly unsuccessful: number;
  readonly running: number;
  readonly lost: number;
}

export interface AgentTeamSnapshot {
  /** 只比较同一读取方式的事实版本，不是计划版本，也不授予停止或写入权。 */
  readonly version: string;
  readonly completionEvidence: AgentTeamCompletionEvidence;
  readonly coordinator: AgentTeamCoordinator;
  readonly members: readonly AgentTeamMember[];
  readonly tasks: readonly AgentTeamTask[];
  readonly conflicts: readonly AgentTeamConflict[];
  /** 仅显式读取历史时有值，false 说明存在无法核实的 transcript 记录。 */
  readonly historyComplete?: boolean;
}

export class AgentTeamVersionConflictError extends Error {
  readonly code = "AGENT_TEAM_VERSION_CONFLICT";

  constructor(readonly expectedVersion: string, readonly actualVersion: string) {
    super("Agent team version changed; read the current snapshot before using its evidence");
    this.name = "AgentTeamVersionConflictError";
  }
}

export interface AgentTeamChildTasks {
  /** 默认运行时保存创建句柄时的身份，而非枚举时重新填写当前协调者。 */
  readonly delegation?: {
    readonly coordinator: AgentTeamCoordinator;
    readonly registration?: symbol;
    readonly agentId: string;
    readonly agentType?: string;
    readonly sessionId?: SessionId;
    readonly executionId?: string;
  };
  readonly sessionId: SessionId;
  readonly executionId: string;
  readonly branchGeneration: number;
  readonly registry: Pick<RuntimeTaskRegistry, "all">;
}

// 原件不随展开传递。只有不可序列化的来源凭据跟随 patch 的对象展开，防止同号重登后旧快照结算新代。
const registration = Symbol("runtimeTask.registration");
const patchOrigin = Symbol("runtimeTask.patchOrigin");
const workPatch = Symbol("runtimeTask.workPatch");
interface WorkClaim {
  readonly generation: string;
  readonly files: readonly string[];
  readonly dependsOn: readonly { readonly taskId: string; readonly executionId: string; readonly generation: string }[];
}
interface Registration {
  readonly work?: WorkClaim;
  readonly scope?: AgentTeamCoordinator;
  readonly token: symbol;
  /** 只作计划版本盐；不是执行凭据，不能拿它提交回调。 */
  readonly generation?: string;
  readonly retired?: Set<string>;
  readonly rollback?: { original: WeakRef<RuntimeTaskSnapshot>; cold?: RuntimeTaskSnapshot };
}
type StoredTask = RuntimeTaskSnapshot & { readonly [registration]?: Registration; readonly [patchOrigin]?: symbol };

export function agentTeamGeneration(task: StoredTask | undefined): string | undefined {
  return task?.[registration]?.generation;
}

export function taskRegistrationToken(task: StoredTask | undefined): symbol | undefined {
  return task?.[registration]?.token ?? task?.[patchOrigin];
}

export function agentTeamWork(task: StoredTask | undefined): WorkClaim | undefined {
  return task?.[registration]?.work;
}

// 修复原因（2026-12-27）：声明属于登记，不属于可展开的进度快照。一次性写意图不随 publish 传播。
export function agentTeamWorkPatch(task: RuntimeTaskSnapshot, claim: WorkClaim): RuntimeTaskSnapshot {
  return Object.defineProperty({ ...task }, workPatch, { value: claim });
}
type TeamRegistry = Pick<RuntimeTaskRegistry, "all" | "agentTeamRegistration" | "hasAgentTeamConflict"> &
  Partial<Pick<RuntimeTaskRegistry, "get">>;

function belongsToScope(task: StoredTask, coordinator: AgentTeamCoordinator): boolean {
  const scope = task[registration]?.scope;
  return !scope || sameAgentTeamCoordinator(scope, coordinator);
}

function isScopedAgent(
  coordinator: AgentTeamCoordinator,
  id: string,
  task: RuntimeTaskSnapshot,
): task is RuntimeTaskSnapshot & { childSessionId: SessionId; parentSessionId: SessionId } {
  return task.type === "local_agent" && !!id.trim() && task.taskId === id && task.agentId === id &&
    !!task.agentType?.trim() && task.parentSessionId === coordinator.sessionId &&
    !!task.childSessionId?.trim() && task.childSessionId !== coordinator.sessionId &&
    (task.branchGeneration ?? 0) === coordinator.branchGeneration && belongsToScope(task, coordinator) &&
    (task.status === "running" || isTerminalRuntimeTask(task));
}

/** 冷恢复失败写回的只是终态占位，不能将其当作有执行权的登记。 */
export function isAgentTeamPlaceholder(
  coordinator: AgentTeamCoordinator,
  id: string,
  task: RuntimeTaskSnapshot,
): boolean {
  return !!task.restoredFromRunMetadata && !task.executionId && isTerminalRuntimeTask(task) &&
    isScopedAgent(coordinator, id, task);
}

/** 热路径和全量快照共用同一归属判据。只投影标量，不外借可变 task、消息 sink 或执行内容。 */
export function registeredAgentTeamMember(
  coordinator: AgentTeamCoordinator,
  id: string,
  task: RuntimeTaskSnapshot | undefined,
  registry?: Pick<RuntimeTaskRegistry, "all" | "hasAgentTeamConflict">,
): RegisteredAgentTeamMember | undefined {
  if (!task || task.restoredFromRunMetadata || !task.executionId?.trim() ||
      !isScopedAgent(coordinator, id, task)) return undefined;
  if (registry && (registry.hasAgentTeamConflict?.(coordinator, id) ??
      registeredMembers(coordinator, Object.entries(registry.all())).collisions.has(id))) return undefined;

  return {
    source: task.traceContext?.attributes?.resumed === true ? "resumed" : "spawned",
    branchGeneration: coordinator.branchGeneration,
    parentSessionId: task.parentSessionId,
    childSessionId: task.childSessionId,
    agentId: task.agentId,
    agentType: task.agentType,
    taskId: task.taskId,
    parentToolCallId: task.parentToolCallId,
    parentTurnId: task.turnId ?? task.traceContext?.turnId,
    executionId: task.executionId,
    status: task.status,
    isBackgrounded: task.isBackgrounded === true,
    parked: task.status === "running" && task.parked === true,
    waitingForPermission: task.status === "running" && task.activity?.waitingForPermission === true,
  };
}

// 不能用 Map.set 的最后一项裁决归属：重复 child 或执行身份使所有相关委派失去唯一性。
function recordClaim(owners: Map<string, string>, key: string, id: string, collisions: Set<string>): void {
  const previous = owners.get(key);
  if (previous === undefined) owners.set(key, id);
  else if (id !== previous) {
    collisions.add(previous);
    collisions.add(id);
  }
}

function registeredMembers(
  coordinator: AgentTeamCoordinator,
  entries: Iterable<[string, RuntimeTaskSnapshot]>,
) {
  const members: RegisteredAgentTeamMember[] = [];
  const children = new Map<string, string>();
  const executions = new Map<string, string>();
  const collisions = new Set<string>();
  for (const [id, task] of entries) {
    const member = registeredAgentTeamMember(coordinator, id, task);
    if (!member) continue;
    recordClaim(children, member.childSessionId, id, collisions);
    recordClaim(executions, member.executionId, id, collisions);
    members.push(member);
  }
  return { members, children, collisions };
}

function appendHistory(
  coordinator: AgentTeamCoordinator,
  entries: Record<string, RuntimeTaskSnapshot>,
  history: ReadonlyMap<string, HistoricalAgentTeamMember | undefined>,
  registered: ReturnType<typeof registeredMembers>,
  members: AgentTeamMember[],
  conflicts: AgentTeamConflict[],
): boolean {
  const candidates: HistoricalAgentTeamMember[] = [];
  const owners = new Map<string, string>();
  const invalid = new Set<string>();
  for (const [id, member] of history) {
    const current = Object.hasOwn(entries, id) ? entries[id] : undefined;
    // 元数据 IO 期间的有效新登记胜出；错父、旧代、异类碰撞不能冒充“完整恢复”。
    if (current && !current.restoredFromRunMetadata) {
      if (!registeredAgentTeamMember(coordinator, id, current) || registered.collisions.has(id)) invalid.add(id);
      continue;
    }
    if (!member || member.source !== "history" || !id.trim() || member.agentId !== id ||
        member.taskId !== id || member.parentSessionId !== coordinator.sessionId ||
        member.branchGeneration !== coordinator.branchGeneration ||
        !member.childSessionId?.trim() || member.childSessionId === coordinator.sessionId ||
        !member.agentType?.trim() || !isTerminalRuntimeTask(member) || registered.children.has(member.childSessionId) ||
        !validTaskTimes(member.resumedAt, member.completedAt) ||
        (current && (!isAgentTeamPlaceholder(coordinator, id, current) ||
          current.childSessionId !== member.childSessionId || current.agentType !== member.agentType))) {
      invalid.add(id);
      continue;
    }
    recordClaim(owners, member.childSessionId, id, invalid);
    candidates.push({
      source: "history", agentId: id, taskId: id, agentType: member.agentType,
      branchGeneration: coordinator.branchGeneration, parentToolCallId: member.parentToolCallId, parentTurnId: member.parentTurnId,
      parentSessionId: coordinator.sessionId, childSessionId: member.childSessionId,
      status: member.status, completedAt: member.completedAt, resumedAt: member.resumedAt,
    });
  }
  for (const candidate of candidates) if (!invalid.has(candidate.agentId)) members.push(candidate);
  for (const taskId of invalid) conflicts.push({ taskId, reason: "history_unverified" });
  return invalid.size === 0;
}

function validTaskTimes(start?: number, end?: number): boolean {
  return (start === undefined || (Number.isFinite(start) && start >= 0)) &&
    (end === undefined || (Number.isFinite(end) && end >= (start ?? 0)));
}

function registryEvidence(task: RuntimeTaskSnapshot, conflicts: AgentTeamConflict[]) {
  const startedAt = task.startedAt.getTime();
  const completedAt = task.completedAt?.getTime();
  // 已记录但无效的时间不是“没有记录”：不能把倒置的结果包装成无时间的成功证据。
  if (!validTaskTimes(startedAt, completedAt)) {
    conflicts.push({ taskId: task.taskId, reason: "invalid_task_time" });
    return {};
  }
  return { startedAt, ...evidence(task.status, "registry", completedAt) };
}

function evidence(status: TeamTaskStatus, source: "registry" | "metadata", completedAt?: number) {
  if (status === "running" || status === "lost" || !TERMINAL_STATUSES.has(status)) return {};
  return { terminalEvidence: Object.freeze({
    source, status, ...(Number.isFinite(completedAt) ? { completedAt } : {}),
  }) };
}

function memberOwner(member: AgentTeamMember): AgentTeamTask["owner"] {
  return {
    role: "member",
    sessionId: member.childSessionId,
    agentId: member.agentId,
    ...(member.executionId ? { executionId: member.executionId } : {}),
  };
}

/** Bash、Workflow、MCP 是登记它们的 Runtime 的工作，不能按它们的 agentId 补造成员。 */
function appendOwnedWork(
  tasks: AgentTeamTask[],
  entries: Record<string, RuntimeTaskSnapshot>,
  scope: AgentTeamCoordinator,
  owner: AgentTeamTask["owner"],
  conflicts: AgentTeamConflict[],
): void {
  const { branchGeneration } = scope;
  for (const [id, task] of Object.entries(entries)) {
    if (
      task.type === "local_agent" || task.restoredFromRunMetadata || !id.trim() ||
      task.taskId !== id || (task.status !== "running" && !isTerminalRuntimeTask(task)) ||
      (task.branchGeneration ?? 0) !== branchGeneration || !belongsToScope(task, scope) ||
      (task.parentSessionId !== undefined && task.parentSessionId !== owner.sessionId)
    ) {
      continue;
    }
    tasks.push({
      registrySessionId: owner.sessionId,
      branchGeneration,
      ...(task.executionId ? { executionId: task.executionId } : {}),
      taskId: id,
      type: task.type,
      status: task.status,
      ...registryEvidence(task, conflicts),
      owner,
    });
  }
}

function appendChildWork(
  coordinator: AgentTeamCoordinator,
  children: Iterable<AgentTeamChildTasks>,
  active: ReadonlyMap<string, RegisteredAgentTeamMember>,
  tasks: AgentTeamTask[],
  conflicts: AgentTeamConflict[],
  parentRegistry?: TeamRegistry,
): void {
  const handles = new Map<string, AgentTeamChildTasks>();
  // 事件投影只带一个委派，但也必须拒绝多个 child 句柄共用同一表，否则与全量目录计数相反。
  const owners = new Map<AgentTeamChildTasks["registry"], AgentTeamChildTasks>();
  const shared = new Set<AgentTeamChildTasks["registry"]>();
  const invalid = new Set<string>();
  for (const child of children) {
    // 枚举时的外层字段不能覆盖创建句柄时的委派；旧连接的清理句柄也不能制造当前表的冲突。
    const binding = child.delegation;
    const member = active.get(child.executionId);
    if (member && member.childSessionId !== child.sessionId) continue;
    if (binding) {
      // 单成员事件仍须核对其他句柄的真实登记；不能让旧代清理句柄污染共享表判定。
      const current = member ?? registeredAgentTeamMember(coordinator, binding.agentId,
        parentRegistry?.get?.(binding.agentId), parentRegistry);
      if (!current || current.status !== "running" || current.agentId !== binding.agentId ||
          current.executionId !== child.executionId || current.childSessionId !== child.sessionId ||
          !sameAgentTeamCoordinator(binding.coordinator, coordinator) ||
          (binding.registration !== undefined && binding.registration !== parentRegistry?.agentTeamRegistration?.(binding.agentId)) ||
          (binding.executionId !== undefined && binding.executionId !== child.executionId) ||
          (binding.sessionId !== undefined && binding.sessionId !== child.sessionId) ||
          (binding.agentType !== undefined && binding.agentType !== current.agentType)) continue;
    }
    const owner = owners.get(child.registry);
    if (owner && (owner.executionId !== child.executionId || owner.sessionId !== child.sessionId)) {
      shared.add(child.registry);
    }
    owners.set(child.registry, child);
    if (!member || member.childSessionId !== child.sessionId) continue;
    const previous = handles.get(child.executionId);
    if (child.registry === parentRegistry || !Number.isSafeInteger(child.branchGeneration) ||
        child.branchGeneration < 0 || (previous && (previous.registry !== child.registry ||
        previous.branchGeneration !== child.branchGeneration))) invalid.add(member.agentId);
    handles.set(child.executionId, child);
  }
  for (const [executionId, handle] of handles) {
    const member = active.get(executionId)!;
    if (shared.has(handle.registry) || invalid.has(member.agentId)) {
      conflicts.push({ taskId: member.taskId, reason: "child_registry_collision" });
      continue;
    }
    appendOwnedWork(tasks, handle.registry.all(), {
      ...coordinator, sessionId: handle.sessionId, branchGeneration: handle.branchGeneration,
    }, memberOwner(member), conflicts);
  }
}

/** 一次同步读取。临时关联只在此次投影内有效，登记、撤销、结算仍只有原 registry 一条写路径。 */
export function projectAgentTeam(
  coordinator: AgentTeamCoordinator,
  registry: Pick<RuntimeTaskRegistry, "all">,
  children: Iterable<AgentTeamChildTasks>,
  history?: ReadonlyMap<string, HistoricalAgentTeamMember | undefined>,
): AgentTeamSnapshot {
  return projectAgentTeamEntries(coordinator, registry.all(), children, history, registry);
}

/** 事件只需当前委派的登记；冷目录没有活登记。两者与全量快照共用执行校验和工作归属。 */
export function projectAgentTeamEntries(
  coordinator: AgentTeamCoordinator,
  entries: Record<string, RuntimeTaskSnapshot>,
  children: Iterable<AgentTeamChildTasks>,
  history?: ReadonlyMap<string, HistoricalAgentTeamMember | undefined>,
  parentRegistry?: TeamRegistry,
): AgentTeamSnapshot {
  const registered = registeredMembers(coordinator, Object.entries(entries));
  const conflicts: AgentTeamConflict[] = [];
  const members: AgentTeamMember[] = [];
  const tasks: AgentTeamTask[] = [];
  const active = new Map<string, RegisteredAgentTeamMember>();
  for (const member of registered.members) {
    if (registered.collisions.has(member.agentId)) {
      conflicts.push({ taskId: member.taskId, reason: "member_collision" });
      continue;
    }
    members.push(member);
    if (member.status === "running") active.set(member.executionId, member);
  }
  const historyComplete = history && appendHistory(coordinator, entries, history, registered, members, conflicts);
  for (const member of members) {
    tasks.push({
      registrySessionId: coordinator.sessionId,
      branchGeneration: coordinator.branchGeneration,
      taskId: member.taskId,
      type: "local_agent",
      status: member.status,
      owner: memberOwner(member),
      ...(member.source === "history"
        ? evidence(member.status, "metadata", member.completedAt)
        : { executionId: member.executionId, ...registryEvidence(entries[member.taskId]!, conflicts) }),
    });
  }
  appendOwnedWork(tasks, entries, coordinator, { role: "coordinator", sessionId: coordinator.sessionId }, conflicts);
  appendChildWork(coordinator, children, active, tasks, conflicts, parentRegistry);
  for (const member of members) Object.freeze(member);
  for (const task of tasks) {
    Object.freeze(task.owner);
    Object.freeze(task);
  }
  for (const conflict of conflicts) Object.freeze(conflict);
  const scope = Object.freeze({
    sessionId: coordinator.sessionId, branchGeneration: coordinator.branchGeneration,
    workspaceIdentity: coordinator.workspaceIdentity, remoteSessionId: coordinator.remoteSessionId,
  });
  // 版本和结算均延迟到显式读取；生命周期事件和目录只要归属，不为它们排序和散列。
  let version: string | undefined;
  let completion: AgentTeamCompletionEvidence | undefined;
  const canonical = (rows: readonly object[]) => rows.map((row) => JSON.stringify(row)).sort();
  const readVersion = () => version ??= createHash("sha256").update(JSON.stringify([
    scope, canonical(members), canonical(tasks), canonical(conflicts), historyComplete,
  ])).digest("hex");
  return Object.freeze({
    get version(): string { return readVersion(); },
    get completionEvidence(): AgentTeamCompletionEvidence {
      if (completion) return completion;
      const counts = { completed: 0, unsuccessful: 0, running: 0, lost: 0 };
      // 只有委派本身能证明成员结算；child 工作、协调者工作以及 lost 都不能补成功。
      for (const task of tasks) {
        if (task.type !== "local_agent") continue;
        if (task.status === "running") counts.running++;
        else if (!task.terminalEvidence) counts.lost++;
        else if (task.terminalEvidence.status === "completed") counts.completed++;
        else counts.unsuccessful++;
      }
      const status = conflicts.length || historyComplete === false || counts.lost ? "incomplete"
        : !members.length ? "empty" : counts.running ? "running"
        : counts.unsuccessful ? "unsuccessful" : "completed";
      completion = Object.freeze({ version: readVersion(), status, ...counts });
      return completion;
    },
    coordinator: scope, members: Object.freeze(members), tasks: Object.freeze(tasks),
    conflicts: Object.freeze(conflicts), ...(history ? { historyComplete } : {}),
  });
}

interface RuntimeTaskWaiter {
  activeBranchOnly?: boolean;
  onAbort?: () => void;
  reject: (error: unknown) => void;
  resolve: (task: RuntimeTaskSnapshot | undefined) => void;
  signal?: AbortSignal;
}

const TERMINAL_STATUSES = new Set<RuntimeTaskSnapshot["status"]>([
  "completed",
  "failed",
  "cancelled",
  "killed",
  "stopped",
  "lost",
]);

// 续接和准备失败回滚必须显式 register。旧回调返回整份旧快照时，即使 executionId 非空也不能借 update 换代。
function rejectsAgentRewrite(current: RuntimeTaskSnapshot, next: RuntimeTaskSnapshot): boolean {
  if (current.type !== "local_agent" && next.type !== "local_agent") return false;
  return current.type !== next.type || current.executionId !== next.executionId ||
    current.agentId !== next.agentId || current.taskId !== next.taskId ||
    current.childSessionId !== next.childSessionId || current.parentSessionId !== next.parentSessionId ||
    current.parentToolCallId !== next.parentToolCallId || current.turnId !== next.turnId ||
    current.traceContext?.turnId !== next.traceContext?.turnId ||
    current.traceContext?.attributes?.resumed !== next.traceContext?.attributes?.resumed ||
    current.branchGeneration !== next.branchGeneration || current.agentType !== next.agentType ||
    !Object.is(current.startedAt.getTime(), next.startedAt.getTime()) ||
    current.restoredFromRunMetadata !== next.restoredFromRunMetadata;
}

export class InMemoryRuntimeTaskRegistry implements RuntimeTaskRegistry {
  private offPeakExecutionId: string | undefined;
  // 只缓存碰撞 ID，不存成员或任务副本。登记关系变化才失效，逐帧转发不扫描整个父登记表。
  private coordinator?: () => AgentTeamCoordinator;
  private collisions?: { scope: AgentTeamCoordinator; ids: Set<string> };

  bindAgentTeamCoordinator(coordinator: () => AgentTeamCoordinator): void {
    if (this.coordinator && this.coordinator !== coordinator) throw new Error("Runtime task registry already has a coordinator");
    this.coordinator = coordinator;
  }
  agentTeamRegistration(id: string): symbol | undefined {
    return this.tasks.get(id)?.[registration]?.token;
  }
  hasAgentTeamConflict(coordinator: AgentTeamCoordinator, id: string): boolean {
    if (!this.collisions || !sameAgentTeamCoordinator(this.collisions.scope, coordinator)) {
      const { collisions } = registeredMembers(coordinator, this.tasks);
      this.collisions = { scope: { ...coordinator }, ids: collisions };
    }
    return this.collisions.ids.has(id);
  }
  private readonly listeners = new Set<(taskId?: string) => void>();
  subscribe(listener: (taskId?: string) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  setOffPeakExecutionId(executionId: string | undefined): void {
    this.offPeakExecutionId = executionId;
  }
  private changed(taskId?: string): void {
    for (const listener of this.listeners) listener(taskId);
  }
  private activeBranchGeneration = 0;
  private readonly backgroundWaiters = new Map<string, Set<RuntimeTaskWaiter>>();
  private readonly tasks = new Map<string, StoredTask>();
  private readonly terminalWaiters = new Map<string, Set<RuntimeTaskWaiter>>();

  register(task: RuntimeTaskSnapshot, resumeFrom?: RuntimeTaskSnapshot): symbol | undefined {
    const previous = this.tasks.get(task.taskId);
    const old = previous?.[registration];
    const scope = this.coordinator ? Object.freeze({ ...this.coordinator() }) : undefined;
    const rollback = previous?.status === "running" && previous.traceContext?.attributes?.resumed === true &&
      old?.rollback?.original.deref() === task;
    // Windows 下 dirname + join 会重写分隔符。原件引用证明是哪次准备，登记时固定的历史事实决定还原内容，
    // 不能让文本路径决定代际，也不能接收路径相同但并非此次准备来源的副本。
    const source = rollback ? old?.rollback?.cold ?? task : task;
    const stamped = {
      ...source,
      ...(!rollback && (source.offPeakExecutionId ?? this.offPeakExecutionId)
        ? { offPeakExecutionId: source.offPeakExecutionId ?? this.offPeakExecutionId }
        : {}),
      branchGeneration: source.branchGeneration ?? this.activeBranchGeneration,
    };
    let binding: Registration = { scope, token: Symbol(),
      ...(stamped.type === "local_agent" && { generation: randomUUID() }) };
    if (resumeFrom) {
      if (stamped.type !== "local_agent" || stamped.status !== "running" || !stamped.executionId?.trim() ||
          stamped.traceContext?.attributes?.resumed !== true || !isTerminalRuntimeTask(resumeFrom) ||
          (previous && resumeFrom !== previous)) return;
      if (!previous) {
        if (!resumeFrom.restoredFromRunMetadata || resumeFrom.executionId !== undefined ||
            !resumeFrom.outputFile?.trim() || resumeFrom.type !== stamped.type ||
            resumeFrom.taskId !== stamped.taskId || resumeFrom.agentId !== stamped.agentId ||
            resumeFrom.agentType !== stamped.agentType || resumeFrom.childSessionId !== stamped.childSessionId ||
            resumeFrom.parentSessionId !== stamped.parentSessionId ||
            (resumeFrom.branchGeneration ?? this.activeBranchGeneration) !== stamped.branchGeneration ||
            (scope && !isScopedAgent(scope, stamped.taskId, stamped))) return;
        const cold = { ...resumeFrom, startedAt: new Date(resumeFrom.startedAt.getTime()),
          branchGeneration: stamped.branchGeneration };
        if (resumeFrom.completedAt) cold.completedAt = new Date(resumeFrom.completedAt.getTime());
        binding = { ...binding, rollback: { original: new WeakRef(resumeFrom), cold } };
      }
    }
    if (previous && (previous.type === "local_agent" || stamped.type === "local_agent")) {
      if (!old || previous.type !== stamped.type || (scope && !belongsToScope(previous, scope))) return;
      if (previous.executionId === stamped.executionId) return;
      if (previous.agentId !== stamped.agentId || previous.agentType !== stamped.agentType ||
          previous.parentSessionId !== stamped.parentSessionId || previous.childSessionId !== stamped.childSessionId ||
          previous.branchGeneration !== stamped.branchGeneration) return;
      const retired = old.retired ?? new Set<string>();
      const origin = (task as StoredTask)[patchOrigin];
      // 热回滚后允许从已还原的终态重新发起准备，但旧快照绝不能改名挤掉在跑的后继。
      const restarting = isTerminalRuntimeTask(previous) && stamped.status === "running" &&
        stamped.traceContext?.attributes?.resumed === true;
      if (!rollback && (!stamped.executionId?.trim() || stamped.restoredFromRunMetadata || retired.has(stamped.executionId) ||
          (origin !== undefined && origin !== old.token && !restarting))) return;
      if (previous.executionId) retired.add(previous.executionId);
      // 修复原因（2026-12-27）：热准备回滚恢复的是原执行证据，不能让下游依赖永久失效；控制凭据仍换新。
      const restored = rollback ? (source as StoredTask)[registration] : undefined;
      if (restored?.generation) binding = { ...binding, generation: restored.generation, work: restored.work };
      binding = { ...binding, retired, rollback: !rollback && isTerminalRuntimeTask(previous) &&
        stamped.traceContext?.attributes?.resumed === true ? { original: new WeakRef(previous) } : undefined };
      if (stamped.status === "running") {
        for (const key of ["messageSink", "activity", "output", "completedAt", "notified", "error", "usage",
          "resultText", "stopInitiator", "offPeakCancelled", "exitCode", "pid", "parked"] as const) delete stamped[key];
      }
      this.releaseWaiters(stamped.taskId);
    }
    if (stamped.type === "local_agent") this.collisions = undefined;
    this.publish(stamped.taskId, stamped, binding);
    return binding.token;
  }

  setActiveBranchGeneration(generation: number): void {
    if (generation === this.activeBranchGeneration) return;
    this.activeBranchGeneration = generation;
    // 修复原因（2026-12-27）：切分支只撤观察者；runner 与清理链仍要等原执行真正停止。
    for (const [id, waiters] of this.terminalWaiters) {
      const task = this.tasks.get(id);
      if (task && this.isActiveBranch(task)) continue;
      for (const waiter of waiters) {
        if (!waiter.activeBranchOnly) continue;
        waiters.delete(waiter);
        if (waiter.onAbort) waiter.signal?.removeEventListener("abort", waiter.onAbort);
        waiter.resolve(undefined);
      }
      if (!waiters.size) this.terminalWaiters.delete(id);
    }
    this.changed();
  }

  update(
    id: string,
    patcher: (task: RuntimeTaskSnapshot) => RuntimeTaskSnapshot,
  ): RuntimeTaskSnapshot | undefined {
    const current = this.tasks.get(id);
    if (!current) return undefined;
    const next = patcher(current);
    // patcher 内重入登记时，原快照已经丢失写权，不能在返回后覆盖新执行。
    const latest = this.tasks.get(id);
    const origin = (next as StoredTask)[patchOrigin];
    if (latest !== current || (origin !== undefined && origin !== current[registration]?.token) ||
        rejectsAgentRewrite(current, next)) return latest;
    if (current.type === "local_agent" && isTerminalRuntimeTask(current)) {
      // 结果、报告指针与执行身份在结算时锁定。仅允许本执行的通知和闲时取消确认继续推进。
      if (current.status !== next.status) return current;
      const notified = next.notified === true && !current.notified;
      const cancelled = next.offPeakCancelled === true && !current.offPeakCancelled;
      if (!notified && !cancelled) return current;
      return this.publish(id, { ...current, ...(notified && { notified }), ...(cancelled && { offPeakCancelled: true }) });
    }
    const work = (next as { [workPatch]?: WorkClaim })[workPatch];
    if (work) {
      const binding = current[registration];
      if (!binding || binding.generation !== work.generation || current.status !== "running") return current;
      return this.publish(id, current, { ...binding, work });
    }
    return next === current ? current : this.publish(id, next);
  }

  requestBackground(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task || isTerminalRuntimeTask(task)) return false;
    this.publish(id, { ...task, isBackgrounded: true });
    return true;
  }

  remove(id: string): void {
    if (this.tasks.get(id)?.type === "local_agent") this.collisions = undefined;
    this.tasks.delete(id);
    this.releaseWaiters(id);
    this.changed(id);
  }

  get(id: string): RuntimeTaskSnapshot | undefined {
    return this.tasks.get(id);
  }

  all(): Record<string, RuntimeTaskSnapshot> {
    return Object.fromEntries(this.tasks);
  }

  waitForBackgroundRequest(
    id: string,
    options?: { signal?: AbortSignal },
  ): Promise<RuntimeTaskSnapshot | undefined> {
    const current = this.tasks.get(id);
    if (!current || isTerminalRuntimeTask(current)) return Promise.resolve(undefined);
    if (current.isBackgrounded) return Promise.resolve(current);
    return this.waitFor(this.backgroundWaiters, id, options);
  }

  isActiveBranch(task: RuntimeTaskSnapshot): boolean {
    return task.branchGeneration === undefined || task.branchGeneration === this.activeBranchGeneration;
  }

  waitForTerminal(
    id: string,
    options?: { signal?: AbortSignal; activeBranchOnly?: boolean },
  ): Promise<RuntimeTaskSnapshot | undefined> {
    const current = this.tasks.get(id);
    if (options?.activeBranchOnly && current && !this.isActiveBranch(current)) return Promise.resolve(undefined);
    if (!current || isTerminalRuntimeTask(current)) return Promise.resolve(current);
    return this.waitFor(this.terminalWaiters, id, options);
  }

  private waitFor(
    waitersByTask: Map<string, Set<RuntimeTaskWaiter>>,
    id: string,
    options?: { signal?: AbortSignal; activeBranchOnly?: boolean },
  ): Promise<RuntimeTaskSnapshot | undefined> {
    const signal = options?.signal;
    if (signal?.aborted) return Promise.reject(abortReason(signal));

    return new Promise((resolve, reject) => {
      const waiter: RuntimeTaskWaiter = { resolve, reject, signal, activeBranchOnly: options?.activeBranchOnly };
      const waiters = waitersByTask.get(id) ?? new Set<RuntimeTaskWaiter>();
      waitersByTask.set(id, waiters);
      waiters.add(waiter);
      if (signal) {
        waiter.onAbort = () => {
          waiters.delete(waiter);
          if (!waiters.size && waitersByTask.get(id) === waiters) waitersByTask.delete(id);
          reject(abortReason(signal));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
    });
  }

  private publish(id: string, input: RuntimeTaskSnapshot, binding = this.tasks.get(id)?.[registration]): RuntimeTaskSnapshot {
    const task = { ...input };
    const terminal = isTerminalRuntimeTask(task);
    if (terminal && binding?.rollback) binding = { ...binding, rollback: undefined };
    Object.defineProperty(task, registration, { value: binding });
    if (task.type === "local_agent") {
      Object.defineProperty(task, patchOrigin, { enumerable: true, value: binding?.token });
    }
    // Object.freeze(Date) 挡不住 setTime；保留 task 引用身份供 runner CAS，日期只外借副本。
    for (const key of ["startedAt", "completedAt"] as const) {
      const time = task[key]?.getTime();
      if (time !== undefined) Object.defineProperty(task, key, { enumerable: true, get: () => new Date(time) });
    }
    if (task.type === "local_agent") {
      const trace = task.traceContext;
      if (trace && trace !== this.tasks.get(id)?.traceContext) task.traceContext = Object.freeze({
        ...trace, ...(trace.attributes && { attributes: Object.freeze({ ...trace.attributes }) }),
      });
      // 在 waiter 和订阅者看到终态前撤销运行期能力，不能只在 Team 投影中隐藏 parked。
      if (terminal) {
        delete task.messageSink;
        delete task.parked;
        delete task.activity;
      } else if (task.activity) task.activity = Object.freeze({ ...task.activity });
      Object.freeze(task);
    }
    this.tasks.set(id, task);
    if (terminal) this.releaseWaiters(id, task);
    else if (task.isBackgrounded) this.resolveWaiters(this.backgroundWaiters, id, task);
    this.changed(id);
    return task;
  }

  private releaseWaiters(id: string, terminal?: RuntimeTaskSnapshot): void {
    this.resolveWaiters(this.terminalWaiters, id, terminal);
    this.resolveWaiters(this.backgroundWaiters, id, undefined);
  }

  private resolveWaiters(
    waitersByTask: Map<string, Set<RuntimeTaskWaiter>>,
    id: string,
    task: RuntimeTaskSnapshot | undefined,
  ): void {
    const waiters = waitersByTask.get(id);
    if (!waiters) return;
    waitersByTask.delete(id);
    for (const waiter of waiters) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      waiter.resolve(task);
    }
  }
}

export function isTerminalRuntimeTask(task: Pick<RuntimeTaskSnapshot, "status">): boolean {
  return TERMINAL_STATUSES.has(task.status);
}

export function hasRunningBackgroundRuntimeTask(registry: RuntimeTaskRegistry): boolean {
  return runningBackgroundRuntimeTasks(registry).length > 0;
}

/** 后台且还在运行的任务；「还有后台工作」只用这一个判据。 */
export function runningBackgroundRuntimeTasks(
  registry: RuntimeTaskRegistry,
): RuntimeTaskSnapshot[] {
  return Object.values(registry.all()).filter(
    (task) => task.isBackgrounded === true && task.status === "running",
  );
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("Runtime task wait aborted");
}
