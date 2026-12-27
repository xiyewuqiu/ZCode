import { z } from "zod";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import {
  AUTOMATION_CREATE_LIMIT,
  AUTOMATION_CREATE_LIMIT_ERROR_CODE,
  resolveWorkspaceKey,
  zcodeAutomationBotDeliveryTargetSchema,
  type ZCodeAutomation,
  type ZCodeAutomationBotDeliveryTarget,
  type ZCodeAutomationCreateParams,
  type ZCodeAutomationLifecycleStatus,
  type ModelSelection,
  type ZCodeAutomationRun,
  type ZCodeAutomationRunOutcome,
  type ZCodeAutomationUpdateParams,
} from "@zcode/shared";
import { getTasksDatabasePath } from "#src/paths.js";
import { computeAutomationNextRunAt } from "#src/session/automationCron.js";
import { prepareTasksDatabase } from "#src/session/tasksDatabase/schema.js";
import * as storage from "./automation/index.js";
import type {
  AutomationRow,
  ClaimedManualAutomationRun,
  DispatchFailure,
  DispatchReceipt,
  ManualDispatch,
  PendingManualRun,
  RescheduleParams,
  RunIdentity,
  SkippedRun,
} from "./automation/index.js";

// 保留 Node 调用方的公开入口；归档和调度均使用同一份存储实现。
export {
  CLAIM_STALE_MS,
  DISPATCH_MAX_ATTEMPTS,
  DISPATCH_RETRY_BASE_MS,
  DISPATCH_RETRY_CAP_MS,
  computeRetryAt,
  pauseAutomationsForArchivedTask,
  type ClaimedManualAutomationRun,
} from "./automation/index.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
type DatabaseSyncInstance = InstanceType<typeof DatabaseSync>;

/** 创建总数超过产品上限；错误码会跨 RPC 保留在 message 中供 UI 识别。 */
export class AutomationCreateLimitError extends Error {
  readonly code = AUTOMATION_CREATE_LIMIT_ERROR_CODE;

  constructor() {
    super(
      `[${AUTOMATION_CREATE_LIMIT_ERROR_CODE}] At most ${AUTOMATION_CREATE_LIMIT} automations may be retained. Delete an existing automation before creating another.`,
    );
    this.name = "AutomationCreateLimitError";
  }
}

/**
 * automation 存储仓库：automations（定义 + 调度状态）与 automation_runs（运行历史 + runId 幂等台账），
 * 与 task index 同库 tasks.sqlite（WAL、多进程安全）。
 *
 * 常规计划由调用方计算；失联回收若已存在执行证据，复用同一领域函数推进计划。
 */
export class AutomationRepo {
  private db: DatabaseSyncInstance | null = null;
  private dbPath: string | null = null;
  private initializePromise: Promise<void> | null = null;
  // db 路径不能从进程级全局 _dataBaseDir（getTasksDatabasePath）解析：
  // vitest threads 池会在同一进程并发跑多个测试文件，各文件的 setDataBaseDir(tempDir)
  // 互相覆盖全局值，导致 repo 与裸 SQL 操作在并发窗口内写进真实库 ~/.zcode/v2（历史脏数据
  // /tmp/ws 系列即因此污染）。改为构造期固定一份 dbPath，测试通过依赖注入传入临时库路径，
  // 生产路径不传则回退 getTasksDatabasePath，向后兼容。
  private readonly resolvedDbPath: string | null;

  constructor(
    dbPath?: string,
    private readonly startupBusyTimeoutMs = 5000,
  ) {
    this.resolvedDbPath = dbPath?.trim() || null;
  }

  private resolveDbPath(): string {
    return this.resolvedDbPath ?? getTasksDatabasePath();
  }

  async ensureReady(): Promise<void> {
    const path = this.resolveDbPath();
    if (this.dbPath && this.dbPath !== path) {
      this.close();
    }
    if (!this.initializePromise) {
      this.initializePromise = this.initialize(path).catch((error) => {
        this.close();
        throw error;
      });
    }
    await this.initializePromise;
  }

  close(options?: { throwOnError?: boolean }): void {
    let closeError: unknown;
    try {
      this.db?.close();
    } catch (error) {
      closeError = error;
      // ignore
    }
    this.db = null;
    this.dbPath = null;
    this.initializePromise = null;
    if (options?.throwOnError && closeError) throw closeError;
  }

  private async initialize(path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    if (!this.db) {
      this.db = new DatabaseSync(path);
      this.dbPath = path;
      this.db.exec(`PRAGMA busy_timeout = ${this.startupBusyTimeoutMs}`);
    }
    await prepareTasksDatabase(this.db, { lockWaitTimeoutMs: this.startupBusyTimeoutMs });
  }

  private getDatabase(): DatabaseSyncInstance {
    if (!this.db) {
      throw new Error("AutomationRepo 未初始化：请先 await ensureReady()");
    }
    return this.db;
  }

  /** 同步写事务内完成认领校验和状态迁移，不能跨 await 让另一连接换掉 owner。 */
  private writeTransaction<T>(write: (db: DatabaseSyncInstance) => T): T {
    const db = this.getDatabase();
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = write(db);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  // ---- 管理 CRUD ----

  async create(
    params: ZCodeAutomationCreateParams,
    options: { nextRunAt: number | null; lifecycleStatus?: ZCodeAutomationLifecycleStatus },
  ): Promise<ZCodeAutomation> {
    storage.assertValidAutomationMode(params.mode);
    await this.ensureReady();
    const now = Date.now();
    const automationId = `automation-${randomUUID()}`;
    const workspaceKey = resolveWorkspaceKey({
      workspacePath: params.workspacePath,
      workspaceIdentity: params.workspaceIdentity,
    });
    const db = this.getDatabase();
    // 仅在 UI 或事务外先 list 再 create，会让多窗口/CronCreate 并发请求同时通过旧计数。
    // BEGIN IMMEDIATE 串行化“全状态总数检查 + 插入”，确保本地任务索引不会突破 20 条。
    db.exec("BEGIN IMMEDIATE");
    try {
      const countRow = db.prepare("SELECT COUNT(*) AS count FROM automations").get() as {
        count: number | bigint;
      };
      if (Number(countRow.count) >= AUTOMATION_CREATE_LIMIT) {
        throw new AutomationCreateLimitError();
      }
      db.prepare(
        `INSERT INTO automations (
          automation_id, title, cron_expr, prompt, model, provider, model_selection,
          workspace_key, workspace_path, workspace_identity, project_id, host_id, additional_directories, target_task_id, bot_delivery_target, location_kind,
          recurring, max_runs, end_at, schedule_rule, schedule_edited_by_user,
          run_count, enabled, lifecycle_status,
          next_run_at, last_run_at, running, claimed_at,
          dispatch_status, dispatch_attempts, retry_at, last_error,
          mode, thought_level,
          created_at, updated_at
        ) VALUES (
          @automation_id, @title, @cron_expr, @prompt, @model, @provider, @model_selection,
          @workspace_key, @workspace_path, @workspace_identity, @project_id, @host_id, @additional_directories, @target_task_id, @bot_delivery_target, 'local',
          @recurring, @max_runs, @end_at, @schedule_rule, 0,
          0, @enabled, @lifecycle_status,
          @next_run_at, NULL, 0, NULL,
          'idle', 0, NULL, NULL,
          @mode, @thought_level,
          @created_at, @updated_at
        )`,
      ).run({
        automation_id: automationId,
        title: params.title,
        cron_expr: params.cronExpr,
        prompt: params.prompt,
        model: null,
        provider: null,
        // 任务配置的显式空值与尚未迁移的 SQL NULL 分开；run 的 SQL NULL 冻结语义不变。
        model_selection: storage.serializeAutomationModelSelection(params.modelSelection) ?? "null",
        mode: params.mode ?? null,
        thought_level: null,
        workspace_key: workspaceKey,
        workspace_path: params.workspacePath,
        workspace_identity: params.workspaceIdentity ?? null,
        project_id: params.projectId ?? null,
        host_id: params.hostId ?? null,
        additional_directories:
          params.additionalDirectories === undefined
            ? null
            : JSON.stringify(
                z.array(z.string().min(1)).max(256).parse(params.additionalDirectories),
              ),
        target_task_id: params.targetTaskId ?? null,
        bot_delivery_target: params.botDeliveryTarget
          ? JSON.stringify(params.botDeliveryTarget)
          : null,
        recurring: params.recurring ? 1 : 0,
        max_runs: params.maxRuns ?? null,
        end_at: params.endAt ?? null,
        schedule_rule: params.scheduleRule ? JSON.stringify(params.scheduleRule) : null,
        enabled: options.lifecycleStatus === "completed" ? 0 : 1,
        lifecycle_status: options.lifecycleStatus ?? "active",
        next_run_at: options.nextRunAt,
        created_at: now,
        updated_at: now,
      });
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return storage.rowToAutomation(storage.getAutomationRow(this.getDatabase(), automationId)!);
  }

  async list(scope?: {
    workspacePath?: string;
    workspaceIdentity?: string;
  }): Promise<ZCodeAutomation[]> {
    await this.ensureReady();
    const workspaceKey = scope?.workspacePath
      ? resolveWorkspaceKey({
          workspacePath: scope.workspacePath,
          workspaceIdentity: scope.workspaceIdentity,
        })
      : null;
    const rows = this.getDatabase()
      .prepare(
        `SELECT * FROM automations
        WHERE (@workspace_key IS NULL OR workspace_key = @workspace_key)
        ORDER BY created_at DESC`,
      )
      .all({ workspace_key: workspaceKey }) as unknown as AutomationRow[];
    return rows.map(storage.rowToAutomation);
  }

  /** 首次派发专用读取：列表可以展示未绑定任务，但派发不能把损坏值当成跟随默认。 */
  async getModelSelectionForDispatch(
    automationId: string,
    workspaceKey: string,
  ): Promise<ModelSelection | undefined> {
    await this.ensureReady();
    const row = storage.getAutomationRow(this.getDatabase(), automationId, workspaceKey);
    if (!row) throw new Error("Automation 不存在或不属于当前工作区");
    const selection = storage.readAutomationModelSelection(row);
    if (selection) return selection;
    // 迁移已把旧默认写为 JSON null。SQL NULL 是缺配置，不能借旧列决定执行默认值。
    const followsWorkspace = row.model_selection === "null";
    if (!followsWorkspace) throw new Error("Automation 模型选择不可用，请重新选择模型与思考档位");
    return undefined;
  }

  /**
   * 仅供后台派发读取 Bot 回推目标；该内部来源信息不进入 automation 展示模型。
   */
  async getBotDeliveryTarget(
    automationId: string,
    workspaceKey?: string,
  ): Promise<ZCodeAutomationBotDeliveryTarget | undefined> {
    await this.ensureReady();
    const raw = storage.getAutomationRow(this.getDatabase(), automationId, workspaceKey)?.bot_delivery_target;
    if (!raw) return undefined;
    try {
      const parsed = zcodeAutomationBotDeliveryTargetSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : undefined;
    } catch {
      // Bug 原因：历史/外部写入的脏 JSON 不能拖垮任务列表或 scheduler；无效来源按未配置处理。
      return undefined;
    }
  }

  async hasTaskBinding(scope: {
    workspacePath: string;
    workspaceIdentity?: string;
    targetTaskId: string;
  }): Promise<boolean> {
    await this.ensureReady();
    const workspaceKey = resolveWorkspaceKey(scope);
    // CronCreate 过去为判断一个 session 的归属而读取并序列化完整列表，任意无关
    // 展示字段损坏都会让安全查询失败。这里仅查询授权判据本身，并严格限定 workspaceKey。
    const row = this.getDatabase()
      .prepare(
        `SELECT 1 AS bound FROM automations
        WHERE workspace_key = @workspace_key AND target_task_id = @target_task_id
        LIMIT 1`,
      )
      .get({ workspace_key: workspaceKey, target_task_id: scope.targetTaskId }) as
      | { bound: number }
      | undefined;
    return row !== undefined;
  }

  async get(automationId: string, workspaceKey?: string): Promise<ZCodeAutomation | null> {
    await this.ensureReady();
    const row = storage.getAutomationRow(this.getDatabase(), automationId, workspaceKey);
    return row ? storage.rowToAutomation(row) : null;
  }

  /** maxRuns 的生命周期口径只统计定时派发；manual run 仅属于 Card 累计展示。 */
  async getScheduledRunCount(automationId: string, workspaceKey?: string): Promise<number | null> {
    await this.ensureReady();
    const row = storage.getAutomationRow(this.getDatabase(), automationId, workspaceKey);
    return row?.scheduled_run_count ?? null;
  }

  /**
   * 编辑定义字段。调用方按需传入重算后的 nextRunAt（改 cron_expr 时）与新的 lifecycleStatus
   * （改 recurring/max_runs 时），仓库不感知 cron 语义。改 cron_expr 时清空 retry 态。
   */
  async update(
    automationId: string,
    params: ZCodeAutomationUpdateParams,
    options?: {
      nextRunAt?: number | null;
      lifecycleStatus?: ZCodeAutomationLifecycleStatus;
      resetRetry?: boolean;
    },
    workspaceKey?: string,
  ): Promise<ZCodeAutomation | null> {
    storage.assertValidAutomationMode(params.mode);
    await this.ensureReady();
    return this.writeTransaction((db) => {
      const existing = storage.getAutomationRow(db, automationId, workspaceKey);
      if (!existing) return null;
      // 重排会覆盖原触发点或把 schedule 锁伪装成 manual。不能一边改计划一边吞掉在途回执。
      if (existing.running && existing.dispatch_status === "claimed" &&
          (options?.resetRetry || options?.nextRunAt !== undefined || options?.lifecycleStatus)) {
        throw new Error("定时任务正在派发，请在本轮派发完成后修改计划");
      }
      return this.updateDefinition(existing, params, options);
    });
  }

  private updateDefinition(
    existing: AutomationRow,
    params: ZCodeAutomationUpdateParams,
    options?: { nextRunAt?: number | null; lifecycleStatus?: ZCodeAutomationLifecycleStatus; resetRetry?: boolean },
  ): ZCodeAutomation {
    const now = Date.now();
    const next: AutomationRow = {
      ...existing,
      title: params.title ?? existing.title,
      cron_expr: params.cronExpr ?? existing.cron_expr,
      prompt: params.prompt ?? existing.prompt,
      // 旧三列只供回滚保留；标题等编辑不能清除尚未迁入的旧选择，也不能参与新版运行读取。
      model: existing.model,
      provider: existing.provider,
      model_selection:
        params.modelSelection === undefined
          ? existing.model_selection
          : (storage.serializeAutomationModelSelection(params.modelSelection ?? undefined) ?? "null"),
      mode: params.mode === undefined ? existing.mode : params.mode,
      thought_level: existing.thought_level,
      recurring: params.recurring === undefined ? existing.recurring : params.recurring ? 1 : 0,
      max_runs: params.maxRuns === undefined ? existing.max_runs : params.maxRuns,
      end_at: params.endAt === undefined ? existing.end_at : params.endAt,
      schedule_rule:
        params.scheduleRule === undefined
          ? existing.schedule_rule
          : params.scheduleRule
            ? JSON.stringify(params.scheduleRule)
            : null,
      schedule_edited_by_user:
        params.scheduleEditedByUser === undefined
          ? existing.schedule_edited_by_user
          : params.scheduleEditedByUser
            ? 1
            : 0,
      next_run_at: options?.nextRunAt === undefined ? existing.next_run_at : options.nextRunAt,
      lifecycle_status: options?.lifecycleStatus ?? existing.lifecycle_status,
      dispatch_attempts: options?.resetRetry ? 0 : existing.dispatch_attempts,
      retry_at: options?.resetRetry ? null : existing.retry_at,
      dispatch_status: options?.resetRetry ? "idle" : existing.dispatch_status,
      // enabled 完整由 lifecycleStatus 推导：仅当调用方显式改了生命周期时才动它
      // （active→入调度=1；completed/failed/paused→出调度=0），否则保持原值。
      // 修复：原实现在 completed/failed 时错误保留 existing.enabled，可能出现「已完成但仍被 claimDue 认领」。
      enabled: options?.lifecycleStatus
        ? options.lifecycleStatus === "active"
          ? 1
          : 0
        : existing.enabled,
      updated_at: now,
    };
    this.writeRow(next);
    return storage.rowToAutomation(next);
  }

  async delete(automationId: string, workspaceKey?: string): Promise<boolean> {
    await this.ensureReady();
    const result = this.getDatabase()
      .prepare(
        `DELETE FROM automations
        WHERE automation_id = @id
          AND (@workspace_key IS NULL OR workspace_key = @workspace_key)`,
      )
      .run({ id: automationId, workspace_key: workspaceKey ?? null });
    return result.changes > 0;
  }

  /** 暂停 / 恢复。paused ↔ active，保留 next_run_at / run_count。 */
  async setEnabled(automationId: string, enabled: boolean, workspaceKey?: string): Promise<void> {
    await this.ensureReady();
    this.getDatabase()
      .prepare(
        `UPDATE automations
        SET enabled = @enabled,
            lifecycle_status = @lifecycle_status,
            updated_at = @now
        WHERE automation_id = @id AND lifecycle_status IN ('active', 'paused')
          AND (@workspace_key IS NULL OR workspace_key = @workspace_key)`,
      )
      .run({
        id: automationId,
        enabled: enabled ? 1 : 0,
        lifecycle_status: enabled ? "active" : "paused",
        now: Date.now(),
        workspace_key: workspaceKey ?? null,
      });
  }

  /**
   * 执行轮自暂停（CronPauseSelf）：只有 active 且 enabled 的任务才转 paused，返回是否真的改了状态。
   * paused / completed / failed / 已删除都返回 false，避免把终态任务改写成 paused。
   * 保留 next_run_at / run_count，恢复仍走 setEnabled(true)。
   */
  async pause(automationId: string, workspaceKey?: string): Promise<boolean> {
    await this.ensureReady();
    const result = this.getDatabase()
      .prepare(
        `UPDATE automations
        SET enabled = 0,
            lifecycle_status = 'paused',
            updated_at = @now
        WHERE automation_id = @id
          AND (@workspace_key IS NULL OR workspace_key = @workspace_key)
          AND lifecycle_status = 'active'
          AND enabled = 1`,
      )
      .run({ id: automationId, now: Date.now(), workspace_key: workspaceKey ?? null });
    return result.changes > 0;
  }

  /** 终态任务手动重跑：回 active、清计数与重试态，nextRunAt 由调用方重算传入。 */
  async restart(
    automationId: string,
    options: { nextRunAt: number | null },
    workspaceKey?: string,
  ): Promise<void> {
    await this.ensureReady();
    // stale 收口失败后用户仍可立即运行；重排 cron 不能顺手释放已经接替的 manual 锁。
    this.getDatabase()
      .prepare(
        `UPDATE automations
        SET lifecycle_status = 'active',
            enabled = 1,
            run_count = 0,
            scheduled_run_count = 0,
            dispatch_attempts = 0,
            retry_at = NULL,
            dispatch_status = 'idle',
            next_run_at = @next_run_at,
            last_error = NULL,
            updated_at = @now
        WHERE automation_id = @id AND lifecycle_status = 'failed' AND dispatch_status <> 'claimed'
          AND (@workspace_key IS NULL OR workspace_key = @workspace_key)`,
      )
      .run({
        id: automationId,
        next_run_at: options.nextRunAt,
        now: Date.now(),
        workspace_key: workspaceKey ?? null,
      });
  }

  /**
   * 立即运行：写入由当前 host 直接持有的 manual run，不修改 automation 的 cron 计划/生命周期。
   * 直派路径过去没有占用 automation running 锁，连续点击会并发投递到同一个 target task，
   * 进而让模型配置 revision 互相踩踏。这里复用 scheduler 的 single-flight 锁；host 派发结算后释放。
   * attempts=1 表示已经交给直接派发方；scheduler 只会在认领超时后做崩溃恢复。
   */
  async runNow(
    automationId: string,
    options: { now: number },
    workspaceKey?: string,
  ): Promise<ClaimedManualAutomationRun | null> {
    await this.ensureReady();
    const db = this.getDatabase();
    db.exec("BEGIN IMMEDIATE");
    try {
      // 旧 owner 在 runNow 前已失联时，先把可能已产生副作用的 claim 收口为 unknown；
      // 本次显式 Run now 仍可创建新的 manual run，但不会重放旧 runId。
      storage.settleUnknownClaims(db, computeAutomationNextRunAt, options.now, { automationId, workspaceKey });
      const row = storage.getAutomationRow(db, automationId, workspaceKey);
      if (!row) {
        db.exec("COMMIT");
        return null;
      }

      const claimed = db
        .prepare(
          `UPDATE automations
          SET running = 1, claimed_at = @now, updated_at = @now
          WHERE automation_id = @id
            AND running = 0
            AND (@workspace_key IS NULL OR workspace_key = @workspace_key)`,
        )
        .run({
          id: automationId,
          now: options.now,
          workspace_key: workspaceKey ?? null,
        });
      if (claimed.changes !== 1) {
        db.exec("COMMIT");
        return null;
      }

      const runId = `${automationId}:manual:${randomUUID()}`;
      db.prepare(
        `INSERT INTO automation_runs (
          run_id, automation_id, workspace_key, scheduled_at, trigger,
          model_selection, dispatch_status, attempts, created_at, updated_at
        ) VALUES (
          @run_id, @automation_id, @workspace_key, @scheduled_at, 'manual',
          @model_selection, 'claimed', 1, @now, @now
        )`,
      ).run({
        run_id: runId,
        automation_id: automationId,
        workspace_key: row.workspace_key,
        scheduled_at: options.now,
        // 认领尚未经过目标 Host 解析；原意图仍在 automation，run 等首次派发再固定。
        model_selection: null,
        now: options.now,
      });
      db.exec("COMMIT");
      return {
        automation: storage.rowToAutomation({
          ...row,
          running: 1,
          claimed_at: options.now,
          updated_at: options.now,
        }),
        run: storage.rowToRun({
          run_id: runId,
          automation_id: automationId,
          workspace_key: row.workspace_key,
          scheduled_at: options.now,
          trigger: "manual",
          model_selection: null,
          dispatch_status: "claimed",
          outcome: null,
          session_id: null,
          error: null,
          attempts: 1,
          created_at: options.now,
          updated_at: options.now,
        }),
      };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  /** 退避中只按 retry_at 认领；否则按原 next_run_at 认领。 */
  async claimDue(now: number): Promise<ZCodeAutomation[]> {
    await this.ensureReady();
    return this.writeTransaction((db) => {
      // 回包缺席不证明未派发；先收口失联的 owner，不能清锁后重发原 runId。
      storage.settleUnknownClaims(db, computeAutomationNextRunAt, now);
      return storage.claimDue(db, now);
    });
  }

  /**
   * 认领 UI「立即运行」产生的 manual run。
   * 立即运行不能改 next_run_at，否则会污染原 cron 节奏；manual run 使用 automation_runs
   * 作队列，短暂占用 automation running 锁来避免和定时触发并发投递同一个 task。
   */
  async claimManualRuns(now: number): Promise<ClaimedManualAutomationRun[]> {
    await this.ensureReady();
    return this.writeTransaction((db) => {
      storage.settleUnknownClaims(db, computeAutomationNextRunAt, now);
      return storage.claimManualRuns(db, now);
    });
  }

  async markDispatched(automationId: string, options: DispatchReceipt): Promise<void> {
    await this.ensureReady();
    this.writeTransaction((db) => storage.markDispatched(db, automationId, options));
  }

  /**
   * 派发失败：transient 累加 attempts 并按退避写 retry_at；达上限后循环任务放弃本轮跳下一个
   * next_run_at（调用方传入），有限次任务转 failed。permanent 直接 failed 终态停用。
   */
  async markDispatchFailed(automationId: string, options: DispatchFailure): Promise<void> {
    await this.ensureReady();
    this.writeTransaction((db) => storage.markDispatchFailed(db, computeAutomationNextRunAt, automationId, options));
  }

  /**
   * owner 退出时收口认领。退出前未收到 Host 回包无法证明没有副作用，
   * 因此与 stale recovery 相同按 unknown 处理，禁止下次启动盲目重派原 runId。
   */
  async releaseClaim(
    automationId: string,
    runId: string,
    workspaceKey: string,
    expectedAttempt: number,
  ): Promise<void> {
    await this.ensureReady();
    this.writeTransaction((db) =>
      storage.releaseClaim(db, computeAutomationNextRunAt, automationId, runId, workspaceKey, expectedAttempt),
    );
  }

  /** 续租必须命中仍在途的同一 manual run，否则迟到的心跳会替后继掩盖失联。 */
  async touchManualClaim(automationId: string, workspaceKey: string, runId: string): Promise<void> {
    await this.ensureReady();
    storage.touchManualClaim(this.getDatabase(), automationId, workspaceKey, runId);
  }

  /**
   * 错过触发窗口：原子地记一条 skipped run + 把 next_run_at 前推到下一个未来触发点 + 复位认领。
   * 不计 run_count。用于 scheduler 启动/恢复后发现 next_run_at 已远早于 now 的补偿跳过。
   * finalize=true 用于纯一次性任务：目标时刻已错过即终态（completed + 停用 + 清空调度），
   * 不得再从兼容性 scheduleRule 推导出后续周期继续执行。
   */
  async skipAndReschedule(params: RescheduleParams): Promise<void> {
    await this.ensureReady();
    this.writeTransaction((db) => storage.skipAndReschedule(db, params));
  }

  // ---- 运行历史 automation_runs ----

  /** 仅供尚未认领的 manual 排队；计划的首发和退避只能由 claimDue 在锁事务内建账。 */
  async upsertRunClaimed(params: PendingManualRun): Promise<void> {
    if (params.trigger !== "manual") throw new Error("Scheduled runs must be claimed by claimDue");
    await this.ensureReady();
    storage.enqueueManualRun(this.getDatabase(), params, Date.now());
  }

  async getDispatchClaim(runId: string): Promise<ZCodeAutomationRun | null> {
    await this.ensureReady();
    return storage.getDispatchClaim(this.getDatabase(), runId);
  }

  /** 首次形成 Submission 时原子固定模型；同号重试只能读取原值。 */
  async fixRunModelSelection(
    runId: string,
    selection: ModelSelection,
    expectedAttempt: number,
  ): Promise<ModelSelection> {
    if (!Number.isSafeInteger(expectedAttempt) || expectedAttempt < 0) {
      throw new Error(`Automation run 尝试号无效: ${runId}`);
    }
    await this.ensureReady();
    return storage.fixRunModelSelection(this.getDatabase(), runId, selection, expectedAttempt);
  }

  /** manual 明确未准入才可写失败并解锁；计划回执必须走计数或退避事务。 */
  async markManualDispatchFailed(params: RunIdentity & { error: string }): Promise<void> {
    if (params.trigger !== "manual" || params.expectedAttempt !== 1) return;
    await this.ensureReady();
    this.writeTransaction((db) => storage.markManualDispatchFailed(db, params));
  }

  /**
   * manual run 首次派发成功结算：原子更新 run 台账与累计运行次数。
   * 手动运行过去只更新 automation_runs，Card 的 runCount 因而只统计定时触发；
   * 同一个 runId 还可能由 direct host、scheduler 崩溃恢复或迟到回报重复结算，所以必须以
   * dispatch_status 首次进入 dispatched 作为幂等边界。manual 不推进 cron/maxRuns/lifecycle，
   * 也不释放 single-flight claim，claim 仍由真实 turn 终态收口。
   */
  async markManualRunDispatched(params: ManualDispatch): Promise<boolean> {
    await this.ensureReady();
    return this.writeTransaction((db) => storage.markManualRunDispatched(db, params));
  }

  /** Host 只能结算已存在的原尝试。先读后写均在同一事务，不能另行补账、解锁或覆盖首个终态。 */
  async markRunOutcome(
    runId: string,
    outcome: ZCodeAutomationRunOutcome,
    error: string | undefined,
    identity: RunIdentity,
  ): Promise<void> {
    await this.ensureReady();
    this.writeTransaction((db) => storage.markRunOutcome(db, runId, outcome, error, identity));
  }

  /** 错过触发窗口：落一条 skipped run（session_id=null），不计 run_count。 */
  async recordSkippedRun(params: SkippedRun): Promise<void> {
    await this.ensureReady();
    storage.recordSkippedRun(this.getDatabase(), params);
  }

  async listRuns(automationId: string, workspaceKey?: string): Promise<ZCodeAutomationRun[]> {
    await this.ensureReady();
    return storage.listRuns(this.getDatabase(), automationId, workspaceKey);
  }

  async getRun(runId: string): Promise<ZCodeAutomationRun | null> {
    await this.ensureReady();
    return storage.getRun(this.getDatabase(), runId);
  }

  async deleteRun(runId: string, workspaceKey?: string): Promise<void> {
    await this.ensureReady();
    storage.deleteRun(this.getDatabase(), runId, workspaceKey);
  }

  /** 保留策略：删除超过 maxAgeMs 的历史 run（防无限增长）。 */
  async pruneRuns(maxAgeMs: number): Promise<number> {
    await this.ensureReady();
    return storage.pruneRuns(this.getDatabase(), maxAgeMs);
  }

  private writeRow(row: AutomationRow): void {
    this.getDatabase()
      .prepare(
        `UPDATE automations SET
          title = @title, cron_expr = @cron_expr, prompt = @prompt, model = @model, provider = @provider,
          model_selection = @model_selection,
          mode = @mode, thought_level = @thought_level,
          recurring = @recurring, max_runs = @max_runs, end_at = @end_at,
          schedule_rule = @schedule_rule,
          schedule_edited_by_user = @schedule_edited_by_user,
          next_run_at = @next_run_at, lifecycle_status = @lifecycle_status,
          dispatch_attempts = @dispatch_attempts, retry_at = @retry_at, dispatch_status = @dispatch_status,
          enabled = @enabled, updated_at = @updated_at
        WHERE automation_id = @automation_id`,
      )
      .run({
        automation_id: row.automation_id,
        title: row.title,
        cron_expr: row.cron_expr,
        prompt: row.prompt,
        model: row.model,
        provider: row.provider,
        model_selection: row.model_selection,
        mode: row.mode,
        thought_level: row.thought_level,
        recurring: row.recurring,
        max_runs: row.max_runs,
        end_at: row.end_at,
        schedule_rule: row.schedule_rule,
        schedule_edited_by_user: row.schedule_edited_by_user,
        next_run_at: row.next_run_at,
        lifecycle_status: row.lifecycle_status,
        dispatch_attempts: row.dispatch_attempts,
        retry_at: row.retry_at,
        dispatch_status: row.dispatch_status,
        enabled: row.enabled,
        updated_at: row.updated_at,
      });
  }
}
