# Workflow Plan 文件与命令契约

## 定位

`workflow-plan` 是 CLI 内置的文件计划能力。它把有向任务图、认领者、检查点、失败恢复、证据和动态 Workflow 派发绑定到同一份版本化 JSON 文件中。计划文件是该能力的唯一事实源，`FilePlanStore` 是唯一写入者；命令入口和 Workflow runner 通过 `workflow-plan/index.ts` 的公开出口访问它。

当前实现文件：

- `packages/cli/src/workflow-plan/index.ts`：唯一公开出口。
- `packages/cli/src/workflow-plan/types.ts`：schema、状态、证据和错误类型。
- `packages/cli/src/workflow-plan/validation.ts`：纯快照校验和证据解析。
- `packages/cli/src/workflow-plan/graph.ts`：依赖图、车道冲突、ready 判定和拓扑序。
- `packages/cli/src/workflow-plan/amendment.ts`：受限计划补丁。
- `packages/cli/src/workflow-plan/store.ts`：文件锁、CAS、原子写入和 Workflow 结算。
- `packages/cli/src/workflow-plan/workflow.ts`：单任务动态 Workflow prompt、journal 进度观察和回执。
- `packages/cli/src/workflow-plan/command.ts`：`zcode plan` 命令解析和结果投影。

## 文件格式

计划文件固定保存为：

```text
<workspace>/.zcode/plans/<planId>.json
```

`planId` 是不含路径分隔符、`.json` 后缀和 Windows 保留设备名的非空标识。计划引用可以是 workspace 内的 `planId`，也可以是一个文件路径；workspace 计划引用的路径必须与请求的 `planId` 一致。

顶层格式：

```json
{
  "schema": "zcode.plan",
  "schemaVersion": 1,
  "planId": "release-2026-12",
  "version": 1,
  "title": "Release checklist",
  "objective": "Complete and verify the release work",
  "createdAt": "2026-12-27T00:00:00.000Z",
  "updatedAt": "2026-12-27T00:00:00.000Z",
  "tasks": []
}
```

`schema` 必须是 `zcode.plan`，`schemaVersion` 必须是 `1`，`version` 是从 `1` 开始的安全整数。创建输入可以省略 schema、schemaVersion、version 和时间戳；store 会写入当前时间并将新计划版本固定为 `1`。每次实际成功变更都将版本加一，并刷新 `updatedAt`。

任务字段：

```ts
interface PlanTask {
  id: string;
  title: string;
  description?: string;
  lane?: string;
  dependsOn: string[];
  status: "pending" | "claimed" | "failed" | "unknown" | "completed" | "skipped";
  claim?: { actorId: string; claimedAt: string };
  checkpoint?: {
    summary: string;
    version: number;
    recordedAt: string;
    fromActorId?: string;
  };
  completedVersion?: number;
  failure?: { reason: string; version: number; recordedAt: string };
  dispatch?: {
    id: string;
    version: number;
    runId?: string;
    sequence?: number;
    reportSequence?: number;
    resumable?: boolean;
  };
  evidence: PlanEvidence[];
  evidenceRequired?: boolean;
}
```

`PlanEvidence.kind` 只能是 `file`、`command`、`workflow` 或 `note`。每项证据都需要唯一非空 `id`、非空 `value`、ISO 时间戳和布尔 `verified`；可选 `summary` 必须是字符串。只有 `file` 和 `workflow` 证据可以标记为 `verified`。完成任务必须有至少一项证据；设置 `evidenceRequired` 时，至少一项证据还必须已验证。

## 图与可执行性

`buildPlanGraph` 是校验、拓扑展示、ready 查询和认领共用的构图入口：

- 任务 ID 必须唯一，依赖 ID 必须存在，不能自依赖或重复依赖。
- 依赖图不能有环；拓扑序使用任务文件顺序保持同层稳定性。
- 任务一旦以非 `pending` 状态保存，其依赖必须已经完成或跳过；后来完成的父任务不能为早先已经开始的子任务补写可用输入。
- 同一 `lane` 中的 `claimed`、`failed` 和 `unknown` 任务不能并存。失败或失联任务仍占用车道，直到 owner 明确恢复或计划被修订。
- `readyTaskIds` 只返回 `pending` 且所有依赖已解析、车道可用的任务。
- `taskAvailable` 同时检查依赖和车道，认领不能只检查依赖。

计划读取、创建和每次写入都会经过同一组状态、证据、dispatch、版本和图不变量校验。校验失败返回 `PlanValidationError`，其 `issues` 是包含 `code`、JSON 路径 `path` 和 `message` 的数组。公开校验码包括 `invalid_document`、`invalid_schema`、`invalid_version`、`invalid_field`、`duplicate_task`、`duplicate_dependency`、`unresolved_dependency`、`lane_conflict`、`missing_dependency`、`self_dependency`、`cycle`、`invalid_claim`、`invalid_evidence` 和 `evidence_required`。

## 写入所有权、锁与 CAS

`createFilePlanStore(workspaceRoot)` 返回 `FilePlanStore`。store 暴露 `workspaceRoot`、`plansRoot`、`planPath()` 以及 `create`、`read`、`readReference`、`claim`、`checkpoint`、`fail`、`recover`、`complete`、`amend` 和 `runWorkflow`。

所有 mutation 请求都带 `planId`、`actorId` 和 `expectedVersion`。store 在等待文件锁之前深克隆请求参数，避免调用者在异步等待期间改写任务、owner、补丁或证据；拿到锁后重新读取计划，比较版本，再执行状态迁移。版本不匹配直接返回 `PlanConflictError`，不会对计划做部分写入。

锁和写入规则：

1. 锁文件为 `<planPath>.lock`，以独占 `wx` 创建；已有锁返回 `lock_unavailable`。
2. 计划内容先写入同目录的随机 `.tmp` 文件，再 `rename` 替换目标文件；临时文件失败会清理。
3. 所有变更在同一锁内完成，并在写入前再次执行完整计划校验。
4. 锁释放后才交接动态 Workflow runner；提交 runner 的异常不等于没有副作用，已观察到的 journal 结算必须保留。
5. `PlanNotFoundError` 表示计划路径不存在或引用的 workspace 计划不存在；非法路径、JSON 或快照字段仍返回校验/解析错误，不会创建第二份事实源。

`PlanConflictError` 的 `reason` 只能是 `lock_unavailable`、`settlement_unconfirmed`、`version_conflict`、`task_conflict`、`not_claimable`、`not_completable` 或 `evidence_required`。其 `details` 至少包含 `planId`、`operation`、`expectedVersion` 和 `actualVersion`，可包含 `dispatchId`、`runId`、`taskId`、`actorId` 和 `exitCode`。

## 任务迁移

### claim

`claim` 只接受 ready 的 `pending` 任务，或同一 actor 对同一 idle claim 的重复认领。认领成功写入 `claim` 并将状态变为 `claimed`。如果任务被依赖、车道、状态或现有 dispatch 阻塞，返回 `not_claimable` 或 `task_conflict`。

### checkpoint

owner 只能为自己持有且尚未 dispatch 的 `claimed` 任务写非空检查点。检查点记录新版本、时间和摘要。传入不同的 `nextActorId` 时，检查点和 owner 转移在同一次 CAS 中完成；目标 actor 必须非空且不能与当前 owner 相同。

### fail

owner 只能将自己的 idle claim 标记为 `failed`，并记录失败原因、结算版本和时间。失败不会自动释放车道，也不会推断副作用已经停止。

### recover

owner 必须对 `failed`、`unknown` 或仍带 dispatch 的 `claimed` 任务提交精确字符串 `confirmed-safe`。恢复将任务重新置为 `claimed`，删除 `failure` 和 `dispatch`，由同一 owner 负责后续 checkpoint、complete 或新的 run。确认不匹配、owner 不匹配或状态不允许时返回 `task_conflict`。

### complete

owner 只能完成自己持有且没有活动 dispatch 的 `claimed` 任务。store 重新解析证据并检查文件证据：`file` 证据必须解析到 workspace 内、计划目录之外的真实普通文件；符号链接、计划文件、锁文件、临时文件和目录都不能作为完成凭据。`workflow` 证据不能由 CLI 手工提交，只能由动态 Workflow 结算生成。通过检查后任务变为 `completed`，记录 `completedVersion` 和证据。

### amend

补丁必须包含非空 `reason`，且只能包含 `title`、`objective`、`addTasks`、`updateTasks` 和 `removeTaskIds`。新增任务只能是没有 claim、结果或证据的 `pending` 定义；更新和删除只允许作用于现有 `pending` 任务。一个补丁中同一任务不能重复操作、同时删除和更新，也不能新增现有 ID。合并后重新做完整图和快照校验；没有任何实际变化的补丁拒绝写入。

## 动态 Workflow 派发与结算

`runWorkflow(input, runner)` 将一次计划任务执行拆成两个版本化 CAS：

```text
读取 expectedVersion
  -> claim + dispatch(id, version = current + 1)
  -> 原子替换计划文件并释放锁
  -> 交接一次 runner(dispatchId, pinned task snapshot)
  -> 仅观察真实 journal progress
  -> settle(expectedVersion = dispatch version)
  -> 写入 completed / failed / unknown 及 receipt
```

派发使用随机 `dispatchId`，并把 `PlanDocument`、计划路径、任务 ID、dispatch ID、任务 prompt 和 `onProgress` 交给 `PlanWorkflowRunner`。prompt 固定当前计划版本、目标任务和直接前置任务的状态、完成版本、检查点与证据；runner 不得重新读取可变计划、编辑计划或启动其他任务。

`preparePlanWorkflow` 返回一次性异步提交函数。`observeDispatch` 只接受非 synthetic、非 truncated 且序号单调递增的真实 journal 事件：

- 从匹配 dispatch 的 `run-started` 建立 run 水位。
- `report` 必须携带相同 `dispatchId`；`started` 绑定唯一 run，`completed` 记录报告序号。
- 相同 run 的 toolCallId、payload.runId 和报告 runId 不一致时视为冲突。
- `run-settled` 只有在绑定 run、`status=completed`、存在已验证完成报告且没有 error、stopReason、supersededBy 或 resumable 时才生成 `completed` receipt。
- `errored` 或 `stopped` 生成 `failed` receipt，并保留 `resumable`；其他情况生成 `unknown`。
- 未观察到匹配结算时生成 `unknown`，原因要求 owner 检查原始 run 后再恢复。
- 模型最终文字和 runner 返回的 `response` 不构成完成证据；结算以 progress journal 的报告和 settlement 为准。

结算 CAS 还会比较派发时的完整计划快照、任务 owner、dispatch ID 和 dispatch version。即使文件版本没有变化，只要文件内容被外部替换，也拒绝用旧 dispatch 令牌写回。成功结算时记录 workflow 证据 `{id: dispatchId, kind: "workflow", value: runId, verified: true}`；失败或未知时保留 dispatch 和 failure 信息供 `recover` 对账。

如果解锁后 runner 已经交接，但 claim 或 settle 失败，命令必须返回 `settlement_unconfirmed`，携带 dispatch ID、已知 run ID 和 exit code；不得自动提交第二次运行。动态 Workflow 的运行权限由 `workflow-mode` 控制，未启用时 `plan run` 在任何派发前失败。

## CLI 命令

命令由 `runPlanCommand(io, args, deps?)` 执行。`io.json=true` 输出结构化 JSON，否则输出简短文本；错误统一返回非零 exit code，冲突会提示先 reconcile 原 dispatch/run。

```text
zcode plan create <plan.json>
zcode plan validate <planId|path>
zcode plan show <planId|path>
zcode plan claim <planId> <taskId> <actorId> <expectedVersion>
zcode plan checkpoint <planId> <taskId> <actorId> <expectedVersion> <summary> [<nextActorId>]
zcode plan fail <planId> <taskId> <actorId> <expectedVersion> <reason>
zcode plan recover <planId> <taskId> <actorId> <expectedVersion> confirmed-safe
zcode plan complete <planId> <taskId> <actorId> <expectedVersion> <evidence.json>
zcode plan amend <planId> <patch.json> <expectedVersion> <actorId>
zcode plan run <planId> [<taskId> <actorId> <expectedVersion>] --workflow-mode onDemand
```

`plan run` 显式指定任务时要求完整的任务、actor 和期望版本；省略三项时只允许计划当前恰好有一个 ready 任务，自动使用 actor `workflow` 和当前版本。命令依赖注入可提供 `store`、`workflowMode` 和 `runWorkflow`，缺少启用的 workflow mode 或 runner 时不派发。

`validate` 返回计划版本、文件路径、拓扑序和 ready task IDs；`show` 返回已校验的完整快照；mutation 命令返回 `{ ok: true, plan, path }`；`run` 额外返回 task 状态、dispatch、runId、reason、error 和 exitCode。

## 公开出口

`workflow-plan/index.ts` 当前公开以下能力：

- 常量：`PLAN_SCHEMA`、`PLAN_SCHEMA_VERSION`、`PLAN_TASK_STATUSES`、`PLAN_EVIDENCE_KINDS`。
- 类型和错误：计划文档/任务/证据/补丁、冲突原因和校验 issue 类型，以及 `PlanConflictError`、`PlanNotFoundError`、`PlanValidationError`。
- 图函数：`buildPlanGraph`、`completionVersion`、`dependenciesResolved`、`readyTaskIds`、`taskAvailable`、`topologicalOrder` 和 `PlanGraph`。
- 校验和补丁：`isRecord`、`parsePlanEvidence`、`validatePlan`、`PlanValidationResult`、`applyPlanAmendment`、`parsePlanAmendment`。
- Workflow contract：`PlanWorkflowInput`、`PlanWorkflowResult`、`PlanWorkflowRunner`。
- CLI/store contract：`runPlanCommand`、`PlanCommandIO`、`PlanCommandDependencies`、`createFilePlanStore`、`FilePlanStore`、各种 mutation input、`PlanMutationResult`、`PlanReadResult` 和 `PlanRunResult`。

该出口不暴露文件锁、内部 transition、dispatch observer 或直接文件 I/O helper；所有计划写入必须经过 `FilePlanStore` 的 CAS 和校验链。

## 验收场景

- 创建计划后文件位于 `.zcode/plans/<planId>.json`，版本为 `1`，非法 schema、ID、依赖和重复任务得到结构化校验问题。
- 并发 mutation 只有一个 `wx` 锁获胜；旧 `expectedVersion` 不能覆盖新版本。
- 认领、检查点转交、失败、`confirmed-safe` 恢复和证据完成都只允许正确 owner，并且每次实际变化只增加一个版本。
- 车道冲突、环、缺失依赖和已启动任务的未完成父依赖不能通过 `validate`、`ready` 或 `claim` 任一入口。
- 文件证据不能使用计划目录、符号链接、目录、锁或临时文件；workflow 证据不能从 `complete` 命令伪造。
- Workflow 只认当前 dispatch 的真实 journal 报告和 settlement；重复 run-started、跨 run 报告、synthetic/truncated 事件、缺失报告和不一致 run ID 都不能写 `completed`。
- runner 在提交后抛错时保留已确认的 receipt；结算未知时不自动重跑，owner 必须先检查原 run 再执行恢复。
- `plan run` 的自动目标只在唯一 ready 任务时可用；workflow mode 关闭或 runner 缺失时不产生计划副作用。
