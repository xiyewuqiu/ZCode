import type { SourceServerRunningTask } from "@zcode/shared";
/* oxlint-disable eslint(max-lines) -- Supervisor 集中维护生命周期、Core 代际和更新回滚状态机，启动恢复锁边界修复不应拆散其原子流程。 */

import { type ChildProcess } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { createServiceLogger } from "@zcode/services/node";
import { SOURCE_SERVER_UPDATE_RUNNING_TASKS_ERROR_CODE } from "@zcode/shared";
import {
  CORE_HEARTBEAT_INTERVAL_MS,
  CORE_KILL_TIMEOUT_MS,
  CORE_READY_TIMEOUT_MS,
  CORE_STOP_GRACE_TIMEOUT_MS,
  CORE_UNRESPONSIVE_HEARTBEAT_PERIODS,
  coreMessageSchema,
  SERVER_CLI_PROTOCOL_VERSION,
  type ControlRequest,
  type LifecycleState,
  type ReleaseManifest,
  type RuntimeIdentity,
  type ServerStatus,
} from "../contracts.js";
import { createControlServer, type ControlHandler } from "../ipc/controlServer.js";
import { ControlRequestError } from "../ipc/controlError.js";
import { DataRootLock, type DataRootLockLoss } from "../runtime/lock.js";
import { resolveServerLayout, type ServerLayout } from "../runtime/paths.js";
import { ReleaseManager } from "../runtime/releaseManager.js";
import { createStatusPersister } from "../runtime/statusSnapshot.js";
import { recoverSupervisorStartup } from "../runtime/startupRecovery.js";
import { waitForUpdateReady } from "../runtime/updateReadiness.js";
import { createRollbackFailure, updateErrorMessage } from "../runtime/updateErrors.js";
import { CrashBudget } from "./crashBudget.js";
import { stopForUpdate } from "./updateIdle.js";
import { updateIdleResult, updateShutdownAck } from "../server-core/index.js";

// 生命周期事件按运维排障判据用 info/warn/error（出问题时运维要能在日志里看到）；
// 高频 heartbeat/task-activity 明细走 debug，避免生产日志膨胀。
const log = createServiceLogger("server-supervisor");

export interface CoreLauncher {
  launch(generation: number, release?: ReleaseManifest | null): ChildProcess;
}

export interface SupervisorOptions {
  layout?: ServerLayout;
  launcher: CoreLauncher;
  version: string;
  /** 当前 Supervisor bundle 所属 immutable release；开发态入口允许缺失。 */
  supervisorReleaseId?: string;
  serviceRegistered?: boolean;
  /** 测试和诊断可缩短 ready 等待；生产默认使用 CORE_READY_TIMEOUT_MS。 */
  coreReadyTimeoutMs?: number;
  /** 测试可缩短 Core 优雅退出和强杀后的终态等待；生产默认使用 contracts 中的停止预算。 */
  coreStopGraceTimeoutMs?: number;
  coreKillTimeoutMs?: number;
  now?: () => number;
  onStopped?: () => void;
  /**
   * 路径上的 data-root lock 已不属于本实例；Core 已停止，调用方按原因结束进程：
   * missing 以非 0 退出，让服务管理器拉起新 owner；taken 以 0 退出，新 owner 已在运行。
   */
  onServerRootLost?: (loss: DataRootLockLoss) => void;
}

// 只重启 Core 的 control `restart` 已删除（R2 §8.1）：整棵进程树重启由发起命令的 CLI 协调。
type LifecycleOperationKind = "stop" | "update" | "uninstall";

export class Supervisor {
  private readonly layout: ServerLayout;
  private readonly lock: DataRootLock;
  private readonly crashBudget: CrashBudget;
  private readonly releaseManager: ReleaseManager;
  private core: ChildProcess | undefined;
  private control: Awaited<ReturnType<typeof createControlServer>> | undefined;
  private state: LifecycleState = "stopped";
  private generation = 0;
  private host: string | null = null;
  private port: number | null = null;
  private startedAt: number | null = null;
  private runningTaskCount = 0;
  private runningTasks: SourceServerRunningTask[] | undefined;
  private lastExitReason: string | null = null;
  private readonly persistStatusSnapshot: () => Promise<void>;
  private lifecycleOperation:
    | { kind: LifecycleOperationKind; promise: Promise<unknown> }
    | undefined;
  private activeRelease: ReleaseManifest | null = null;
  private coreVersion: string | undefined;
  private coreReleaseId: string | undefined;
  /**
   * 当前 Core 的致命原因摘要：Core 发来的 fatal，或 Supervisor 判定的无响应；随 Core 作用域清空，
   * Core 退出时拼进 lastExitReason。
   */
  private coreFatalMessage: string | undefined;
  /** 当前 ready Core 已连续多少个 heartbeat 周期没有 IPC 消息；随 Core 作用域清空。 */
  private coreSilentPeriods = 0;
  private coreLivenessTimer: NodeJS.Timeout | undefined;
  private serverRootLost = false;
  private starting?: Promise<ServerStatus>;
  private coreTerminated = false;
  private restartReadyTimer?: NodeJS.Timeout;
  private updatingRelease = false;

  public constructor(private readonly options: SupervisorOptions) {
    this.layout = options.layout ?? resolveServerLayout();
    this.lock = new DataRootLock(this.layout.lockFile);
    this.crashBudget = new CrashBudget({ now: options.now });
    this.releaseManager = new ReleaseManager(this.layout);
    this.persistStatusSnapshot = createStatusPersister(
      this.layout.statusFile,
      () => this.status(),
      (error) => log.warn("failed to persist status snapshot", error),
      () => this.ownsServerRoot(),
    );
  }

  private async ownsServerRoot(): Promise<boolean> {
    // Bug 原因（ZCT-2112854001415753728）：daemon 运行中 server root 被删除或替换后，本实例的锁、control socket
    // 和 Core 写的 ingress-token 都随旧目录消失，Supervisor 却仍按路径把 ready 与旧端口写进新 root 的 status.json。
    // probe 与 serve --daemon 都把这份快照当成新 root 的 daemon，随后读 token 失败；OS service 的 unit 仍 active，
    // start 不会拉起新实例，每次重连都一样。
    // 修复：写快照前确认路径上的锁仍是自己的；不是就不再写，停掉 Core 后结束进程，由服务管理器或下一次
    // serve --daemon 拉起真正的 owner。
    if (this.serverRootLost) return false;
    const loss = await this.lock.readLoss();
    if (!loss) return true;
    this.serverRootLost = true;
    void this.stepDownAfterServerRootLost(loss);
    return false;
  }

  private async stepDownAfterServerRootLost(loss: DataRootLockLoss): Promise<void> {
    log.error("data-root lock is gone or owned by another instance; stopping this supervisor", {
      serverRoot: this.layout.serverRoot,
      loss,
    });
    // 不走 stopInternal：control.close() 与锁释放按路径清理，路径上的 socket 和锁可能已属于新 owner。
    await this.stopCore("server root lost").catch((error: unknown) => {
      log.error("failed to stop server core after server root was lost", error);
    });
    this.options.onServerRootLost?.(loss);
  }

  public async start(): Promise<ServerStatus> {
    if (this.starting) return this.starting;
    if (this.serverRootLost || this.lifecycleOperation) {
      throw new Error("Supervisor cannot start during a lifecycle transition");
    }
    // ensure/acquire 也属于启动；不能让重复启动在第一次 await 后再去竞争自己的锁。
    if (this.control || this.core) return this.status();
    const starting = this.startInternal();
    this.starting = starting;
    try {
      return await starting;
    } finally {
      if (this.starting === starting) this.starting = undefined;
    }
  }

  private async startInternal(): Promise<ServerStatus> {
    await this.releaseManager.ensure();
    await this.lock.acquire();
    try {
      // 启动恢复会回写 current.json 并删除 update-transaction.json，必须先取得
      // data-root 单实例锁；否则存活 Supervisor 的 apply-update 会与第二个启动者竞态，
      // 造成内存继续运行新 release、磁盘 current pointer 却被回滚到旧 release。
      await recoverSupervisorStartup(
        this.releaseManager,
        this.layout.uninstalledFile,
        this.layout.serverRoot,
        async (error) => {
          this.state = "stop-failed";
          this.lastExitReason = `update rollback recovery failed: ${updateErrorMessage(error)}`;
          await this.persistStatusSnapshot();
        },
      );
      // recovery 可能已经恢复 current pointer；必须在恢复后读取，避免启动已回滚的 candidate。
      this.activeRelease = await this.releaseManager.readCurrentForExecution();
      await mkdir(this.layout.runDir, { recursive: true, mode: 0o700 });
      const handler: ControlHandler = (request) => this.handleControl(request);
      this.control = await createControlServer(this.layout.controlEndpoint, handler);
      this.state = "starting";
      log.info("supervisor started", {
        serverRoot: this.layout.serverRoot,
        version: this.options.version,
      });
      this.launchCore();
      await this.persistStatusSnapshot();
      return this.status();
    } catch (error) {
      // 只在 recovery 失败时释放锁是不够的：mkdir、control server、Core 启动或
      // 初始状态落盘失败会留下锁（以及可能已启动的 Core），同一 Supervisor 重试会把
      // 自己识别成另一个实例。启动临界区必须在确认 Core/control 都收口后才释放锁。
      const recoveryFailed = this.state === "stop-failed";
      let coreStopped = this.core === undefined;
      if (this.core) {
        try {
          await this.stopUnreadyCore("startup-failed");
          coreStopped = true;
        } catch (stopError) {
          log.error("failed to stop Core after supervisor startup failure", stopError);
        }
      }

      let controlClosed = this.control === undefined;
      // 未确认终态时保留控制入口，后续显式 stop 才能接管失败的启动收尾。
      if (coreStopped && this.control) {
        try {
          await this.control.close();
          this.control = undefined;
          controlClosed = true;
        } catch (closeError) {
          log.error("failed to close control server after supervisor startup failure", closeError);
        }
      }

      if (coreStopped && controlClosed) {
        // 恢复失败本身已经写入 stop-failed；即使没有 Core/control 需要收口，也保留该
        // 状态，让 status 继续暴露待人工处理的事务，同时释放锁允许同实例稍后重试。
        this.state = recoveryFailed ? "stop-failed" : "stopped";
        await this.persistStatusSnapshot().catch((snapshotError) => {
          log.warn(
            "failed to persist stopped state after supervisor startup failure",
            snapshotError,
          );
        });
        await this.lock.release();
      } else {
        this.state = "stop-failed";
        await this.persistStatusSnapshot().catch((snapshotError) => {
          log.warn(
            "failed to persist stop-failed state after supervisor startup failure",
            snapshotError,
          );
        });
      }
      throw error;
    }
  }

  public async stop(reason = "requested"): Promise<ServerStatus> {
    return await this.runLifecycleOperation("stop", () => this.stopInternal(reason));
  }

  private async stopInternal(reason: string): Promise<ServerStatus> {
    if (this.starting) await this.starting;
    if (this.serverRootLost || (!this.core && !this.control)) return this.status();
    if (reason === "startup-failed") await this.stopUnreadyCore(reason);
    else await this.stopCore(reason);
    return this.finishStop(reason);
  }

  // 条件停止已取得本代终态；收口只负责快照、control 和锁，不能再经普通 stopCore 停一次。
  private async finishStop(reason: string): Promise<ServerStatus> {
    if (this.serverRootLost) return this.status();
    if (this.core) throw new Error("Server Core changed before Supervisor shutdown");
    this.state = "stopped";
    await this.persistStatusSnapshot();
    if (this.serverRootLost) return this.status();
    await this.control?.close();
    this.control = undefined;
    await this.lock.release();
    log.info("supervisor stopped", { reason });
    this.options.onStopped?.();
    return this.status();
  }

  private async stopCore(reason: string, requestId?: string): Promise<boolean> {
    const core = this.core;
    if (!core) return requestId === undefined;
    const generation = this.generation;
    const previousReason = this.lastExitReason;
    const isCurrent = () => this.core === core && this.generation === generation;
    this.state = "stopping";
    this.lastExitReason = reason;
    log.info("stopping server core", { reason, pid: core.pid });
    try {
      const stopped = await new Promise<boolean>((resolve, reject) => {
        // 发出 SIGKILL 后不能最多等两秒便无条件返回：未观察到子进程终态
        // 也会释放 data-root lock，随后可启动第二个 Core。只有 exit/close 能证明进程
        // 已收口；强杀后仍无终态必须失败并保留 Core 引用和锁。
        let killTimer: NodeJS.Timeout | undefined;
        let settled = false;
        let acknowledged = false;
        let activityAfterProbe = false;
        const settle = (result: boolean | Error): void => {
          if (settled) return;
          settled = true;
          clearTimeout(graceTimer);
          if (killTimer) clearTimeout(killTimer);
          core.off("exit", finish);
          core.off("close", finish);
          core.off("message", onMessage);
          core.off("disconnect", onDisconnect);
          core.off("error", onError);
          if (result instanceof Error) reject(result);
          else resolve(result);
        };
        // 正常 IPC 断连可以先于 OS 终态，但断连前没有收到本次 ACK 就不能再用晚到消息补票。
        const onDisconnect = (): void => {
          if (requestId && !acknowledged) settle(new Error("Core disconnected before shutdown ACK"));
        };
        const onError = (error: Error): void => {
          if (requestId) settle(new Error("Core failed during conditional shutdown", { cause: error }));
        };
        const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
          if (!isCurrent()) {
            settle(new Error("Server Core changed while stopping"));
            return;
          }
          // 条件停止只接受本次排空确认和真实正常退出；进程死亡、exit 消息或超时都不能代替证明。
          if (requestId && (!acknowledged || activityAfterProbe || code !== 0 || signal !== null ||
              this.coreFatalMessage !== undefined || performance.now() >= deadline)) {
            settle(new Error(this.coreFatalMessage ??
              `Core shutdown was not confirmed (ack=${acknowledged}, activity=${activityAfterProbe}, code=${code}, signal=${signal})`));
            return;
          }
          settle(true);
        };
        const onMessage = (raw: unknown): void => {
          if (settled || !isCurrent() || this.coreTerminated || this.state !== "stopping") return;
          if (requestId) {
            if (performance.now() >= deadline) {
              stopDeadline();
              return;
            }
            // launchCore 的常驻监听先更新活动。明确拒绝仍能恢复 ready，但出现过活动后
            // 即使紧接着归零，也不允许同一证明再配合 ACK 提交版本。
            if (this.runningTaskCount > 0) activityAfterProbe = true;
            // 通用 schema 会剥离条件 ACK 的请求字段，必须对原帧按本次请求严格匹配。
            const ack = updateShutdownAck.safeParse(raw);
            if (ack.success && ack.data.generation === generation && ack.data.requestId === requestId) {
              acknowledged = true;
              return;
            }
            const refusal = updateIdleResult.safeParse(raw);
            if (!acknowledged && refusal.success && !refusal.data.idle &&
                refusal.data.generation === generation && refusal.data.requestId === requestId) {
              settle(false);
            }
          } else if (raw && typeof raw === "object" && "type" in raw && raw.type === "shutdown-ack" &&
              Object.keys(raw).length === 1) {
            // 旧 Core 只发无参数确认。不能把前次条件停止的迟到 ACK 计到本次普通停止上。
            acknowledged = true;
          }
        };
        const fail = (): void => {
          settle(new Error(`Server Core pid ${core.pid ?? "unknown"} did not terminate after SIGKILL`));
        };
        const stopDeadline = (): void => {
          if (settled || killTimer) return;
          if (!isCurrent() || requestId) {
            settle(new Error(`Core conditional shutdown not confirmed (ack=${acknowledged})`));
            return;
          }
          log.warn("server core did not exit within grace period, sending SIGKILL", {
            pid: core.pid, acknowledged,
          });
          try {
            core.kill("SIGKILL");
          } catch (error) {
            log.error("failed to signal server core; awaiting terminal event", error);
          }
          if (!settled) {
            killTimer = setTimeout(fail, this.options.coreKillTimeoutMs ?? CORE_KILL_TIMEOUT_MS);
          }
        };
        const graceMs = this.options.coreStopGraceTimeoutMs ?? CORE_STOP_GRACE_TIMEOUT_MS;
        // 条件停机没有强杀路径。沿用总等待预算，超时只报不确定，绝不追加普通 shutdown。
        const timeoutMs = requestId ? graceMs + (this.options.coreKillTimeoutMs ?? CORE_KILL_TIMEOUT_MS) : graceMs;
        const deadline = performance.now() + timeoutMs;
        const graceTimer = setTimeout(stopDeadline, timeoutMs);
        core.once("exit", finish);
        core.once("close", finish);
        core.on("message", onMessage);
        if (requestId) {
          core.once("disconnect", onDisconnect);
          core.once("error", onError);
        }
        try {
          const command = requestId
            ? { command: "shutdown-if-idle", generation, requestId }
            : { command: "shutdown" };
          core.send(command, (error) => {
            if (error && !settled) stopDeadline();
          });
        } catch {
          stopDeadline();
        }
      });
      // exit 回调到此处仍隔着一次微任务。不能清空替代实例，普通停止也不能继续释放它的锁。
      if (!isCurrent()) throw new Error("Server Core changed while stopping");
      if (this.serverRootLost && requestId) return false;
      if (!stopped) {
        if (this.coreTerminated || this.coreFatalMessage !== undefined || !core.connected) {
          throw new Error(this.coreFatalMessage ?? "Server Core unavailable after shutdown refusal");
        }
        this.state = "ready";
        this.lastExitReason = previousReason;
        await this.persistStatusSnapshot();
        return false;
      }
    } catch (error) {
      if (isCurrent()) {
        // stopping 阶段的终态已由本等待者接管；即使 ACK 丢失也不能保留已死亡的 PID。
        if (this.coreTerminated) {
          this.core = undefined;
          this.clearCoreScopedStatus();
        }
        this.state = "stop-failed";
        this.lastExitReason = updateErrorMessage(error).slice(0, 500);
        await this.persistStatusSnapshot();
      }
      throw error;
    }
    this.core = undefined;
    this.clearCoreScopedStatus();
    return true;
  }

  private async stopUnreadyCore(reason: string): Promise<boolean> {
    // Core 在 ready 之前就会上报初始活动。启动预算到期不是用户授权中断工作。
    if (this.core && this.runningTaskCount > 0) {
      this.state = "stop-failed";
      const message = `Cannot stop active Server Core after ${reason}`.slice(0, 500);
      this.lastExitReason = message;
      await this.persistStatusSnapshot();
      throw new Error(message);
    }
    return this.stopCore(reason);
  }

  private async stopRollbackCore(force: boolean): Promise<void> {
    const core = this.core;
    if (!core) return;
    if (this.state !== "ready") {
      if (force) await this.stopCore("update-rollback");
      else await this.stopUnreadyCore("update-rollback");
      return;
    }
    // completeUpdate 也可能在 ready 后失败。新代已经能接单，不能沿用旧代的证明或直接强停。
    if (!(await this.stopForMaintenance("update-rollback", core, this.generation, force))) {
      throw new Error("Cannot roll back: candidate Core is busy or shutdown is unconfirmed");
    }
  }

  private stopForMaintenance(
    reason: "update" | "update-rollback" | "uninstall",
    core: ChildProcess | undefined,
    generation: number,
    force: boolean,
  ): Promise<boolean> {
    return stopForUpdate({
      core, generation, force,
      timeoutMs: this.options.coreStopGraceTimeoutMs,
      canStop: () => this.core === core && this.generation === generation && this.state === "ready" &&
        !this.serverRootLost && !this.coreTerminated && this.coreFatalMessage === undefined &&
        (force || this.runningTaskCount === 0) && core?.exitCode === null && core.signalCode === null && !core.killed,
      stop: (requestId) => this.stopCore(reason, requestId),
    });
  }

  private async applyUpdate(force: boolean): Promise<unknown> {
    const core = this.core;
    const generation = this.generation;
    const pending = await this.releaseManager.readPending();
    if (!pending) throw new Error("No pending release is prepared");
    if (this.runningTaskCount > 0 && !force) {
      throw new ControlRequestError(
        SOURCE_SERVER_UPDATE_RUNNING_TASKS_ERROR_CODE,
        "Running tasks require --force for update",
        false,
      );
    }
    const previous = await this.releaseManager.readCurrent();
    // turn 终态早于队列和发布排空；零计数仅允许询问本代 Core，不能直接进入有强杀预算的 stopCore。
    const stopped = await this.stopForMaintenance("update", core, generation, force);
    if (!stopped) {
      throw new ControlRequestError(
        SOURCE_SERVER_UPDATE_RUNNING_TASKS_ERROR_CODE,
        "Server Core is busy or could not confirm idle; update was not started",
        false,
      );
    }
    if (this.serverRootLost || this.core || this.generation !== generation) {
      throw new Error("Server Core ownership changed before applying update");
    }
    this.updatingRelease = true;
    this.state = "updating";
    await this.persistStatusSnapshot();
    try {
      if (this.serverRootLost) throw new Error("Supervisor lost the server root");
      await this.releaseManager.applyPendingWithTransaction(previous);
      this.activeRelease = pending;
      this.state = "starting";
      this.launchCore();
      await waitForUpdateReady(
        () => this.state,
        this.options.coreReadyTimeoutMs ?? CORE_READY_TIMEOUT_MS,
      );
      await this.releaseManager.completeUpdate();
      log.info("release applied", { version: pending.version });
      return { applied: true, version: pending.version };
    } catch (error) {
      if (this.serverRootLost) throw error;
      // 保留真实 ready 状态直到停机方式选定；先改为 updating 会绕过候选的忙闲保护。
      try {
        await this.stopRollbackCore(force);
      } catch (stopError) {
        log.error("failed to stop unhealthy release during rollback", stopError);
        await this.persistStatusSnapshot();
        throw stopError;
      }
      if (this.serverRootLost || this.core) throw new Error("Server Core ownership changed during rollback");
      this.state = "updating";
      // 恢复 current 指针，避免下一次启动继续使用坏 release。
      log.error("release apply failed, restoring previous current pointer", error);
      try {
        await this.releaseManager.restoreCurrent(previous);
        await this.releaseManager.completeUpdate();
      } catch (rollbackError: unknown) {
        this.state = "stop-failed";
        this.lastExitReason = `rollback pointer restore failed: ${updateErrorMessage(rollbackError)}`;
        await this.persistStatusSnapshot();
        throw createRollbackFailure(error, rollbackError);
      }
      this.activeRelease = previous;
      // 回滚不仅恢复 pointer，还要立即拉起旧 release；否则 daemon 会以 stopped 留在
      // 不可用状态，用户必须手工 restart 才能恢复服务。
      this.state = "stopped";
      if (previous) {
        this.state = "starting";
        try {
          this.launchCore();
          await waitForUpdateReady(
            () => this.state,
            this.options.coreReadyTimeoutMs ?? CORE_READY_TIMEOUT_MS,
          );
        } catch (rollbackError) {
          log.error("previous release rollback failed", rollbackError);
          // 旧 release ready 超时只改状态会让仍存活的 Core、PID 和 lock 与 stopped 脱节；复用 stopCore 等待 exit/close，失败则保持 stop-failed。
          await this.stopRollbackCore(force);
          this.state = "stopped";
        }
      }
      await this.persistStatusSnapshot();
      throw error;
    } finally {
      this.updatingRelease = false;
    }
  }

  public status(): ServerStatus {
    return {
      protocolVersion: SERVER_CLI_PROTOCOL_VERSION,
      state: this.state,
      pid: this.core?.pid ?? null,
      port: this.port,
      host: this.host,
      // status.version 保持 Core/current release 的兼容语义；Supervisor 自身版本与 release
      // 由独立 runtime-identity control 返回，避免向严格持久化 schema 增加字段击穿旧版回滚。
      version: this.activeRelease?.version ?? this.options.version,
      generation: this.generation,
      startedAt: this.startedAt,
      lastExitReason: this.lastExitReason?.slice(0, 500) ?? null,
      serviceRegistered: this.options.serviceRegistered ?? false,
      runningTaskCount: this.runningTaskCount,
      crashBudget: this.crashBudget.snapshot(),
      updatedAt: Date.now(),
    };
  }

  private runtimeIdentity(): RuntimeIdentity {
    return {
      supervisorVersion: this.options.version,
      ...(this.options.supervisorReleaseId
        ? { supervisorReleaseId: this.options.supervisorReleaseId }
        : {}),
      ...(this.activeRelease?.version ? { activeReleaseVersion: this.activeRelease.version } : {}),
      ...(this.activeRelease?.releaseId ? { activeReleaseId: this.activeRelease.releaseId } : {}),
      ...(this.coreVersion ? { coreVersion: this.coreVersion } : {}),
      ...(this.coreReleaseId ? { coreReleaseId: this.coreReleaseId } : {}),
    };
  }

  private launchCore(): void {
    if (this.serverRootLost || this.core) throw new Error("Server Core ownership changed");
    const generation = ++this.generation;
    let child: ChildProcess;
    try {
      child = this.options.launcher.launch(generation, this.activeRelease);
    } catch (error) {
      this.lastExitReason = `core launch failed: ${updateErrorMessage(error)}`.slice(0, 500);
      throw error;
    }
    this.core = child;
    this.clearCoreScopedStatus();
    this.coreTerminated = false;
    log.info("launching server core", { generation, pid: child.pid });
    child.on("message", (raw: unknown) => this.handleCoreMessage(child, generation, raw));
    const isCurrent = () => this.core === child && this.generation === generation && !this.coreTerminated;
    let spawnErrorReason: string | undefined;
    const handleTerminal = (reason: string): void => {
      if (!isCurrent()) return;
      this.coreTerminated = true;
      if (this.state === "stopping" || this.state === "stopped") return;
      // Bug 原因：Core 启动失败时先发 fatal 再退出，旧逻辑用退出码覆盖 fatal，status 只剩
      // "core exited code=1"，CLI 与远端都看不到 Core 为什么起不来（3.16.2 远端超时工单）。
      // fatal 拼在退出码之后保留，并受 status schema 的 500 字符上限约束。
      const exitReason = this.coreFatalMessage
        ? `${reason}: ${this.coreFatalMessage}`.slice(0, 500)
        : reason;
      if (this.state === "stop-failed") {
        // stop 已失败时继续保留锁；迟到的终态只清除已死亡 child，不得计入 crash budget
        // 或启动替代 Core。用户重试 stop 后再释放 control socket 与 data-root lock。
        this.core = undefined;
        this.clearCoreScopedStatus();
        this.lastExitReason = exitReason;
        void this.persistStatusSnapshot();
        return;
      }
      this.core = undefined;
      this.clearCoreScopedStatus();
      this.recordCrash(generation, exitReason);
    };
    // fork 的 execPath 不存在/不可执行时 Node 只发 error + close，不发 exit。
    // error 与 exit 必须共用一次性终态，否则未处理的 error 会杀死 Supervisor，并让更新
    // 已写入的新 current pointer 绕过 catch/rollback。
    // error 可能重复，也可能晚于 exit。保留消费器，旧实例不能覆盖当前实例的诊断。
    child.on("error", (error: Error & { code?: string }) => {
      if (!isCurrent()) return;
      log.error("server core process error", error);
      if (this.state === "stopping" || this.state === "stop-failed") return;
      const reason = `core process error code=${error.code ?? "unknown"}: ${error.message}`.slice(0, 500);
      if (this.state === "starting") spawnErrorReason = reason;
      this.lastExitReason = this.coreFatalMessage ?? reason;
      void this.persistStatusSnapshot();
    });
    child.once("exit", (code, signal) => {
      handleTerminal(
        spawnErrorReason ?? `core exited code=${code ?? "null"} signal=${signal ?? "none"}`,
      );
    });
    child.once("close", (code, signal) => {
      handleTerminal(
        spawnErrorReason ?? `core closed code=${code ?? "null"} signal=${signal ?? "none"}`,
      );
    });
  }

  private recordCrash(generation: number, reason: string): void {
    this.lastExitReason = reason.slice(0, 500);
    const decision = this.crashBudget.recordCrash();
    this.state = decision.shouldRestart ? "crashed" : "crash-loop-stopped";
    void this.persistStatusSnapshot();
    if (!decision.shouldRestart) {
      log.error("server core crash budget exhausted", { lastExitReason: this.lastExitReason });
      return;
    }
    // 候选及回滚由 applyUpdate 独占。旧退避定时器不能在下一代恰好也 crashed 时抢跑。
    if (this.updatingRelease || this.serverRootLost) return;
    log.warn("server core crashed, scheduling restart", { reason, delayMs: decision.delayMs });
    setTimeout(() => {
      if (this.state !== "crashed" || this.generation !== generation || this.core ||
          this.serverRootLost || this.updatingRelease || this.lifecycleOperation?.kind === "stop") return;
      this.state = "starting";
      try {
        this.launchCore();
      } catch (error) {
        this.recordCrash(this.generation, `core restart failed: ${updateErrorMessage(error)}`);
        return;
      }
      void this.persistStatusSnapshot();
      const restarted = this.generation;
      // CLI 只等待首启；后台重启需要自己的 ready 截止点。先收口本代再按崩溃退避。
      this.restartReadyTimer = setTimeout(() => {
        if (this.state !== "starting" || this.generation !== restarted || this.serverRootLost) return;
        const reason = this.coreFatalMessage ?? "Timed out waiting for restarted Server Core ready";
        void this.stopUnreadyCore(reason).then((stopped) => {
          if (stopped && this.generation === restarted && this.state === "stopping" && !this.serverRootLost) {
            this.recordCrash(restarted, reason);
          }
        }).catch((error) => log.error("failed to stop unready server core", error));
      }, this.options.coreReadyTimeoutMs ?? CORE_READY_TIMEOUT_MS);
      this.restartReadyTimer.unref();
    }, decision.delayMs).unref();
  }

  private handleCoreMessage(child: ChildProcess, expectedGeneration: number, raw: unknown): void {
    // 旧 child 的 message listener 会跨 generation 存活，延迟 heartbeat/ready
    // 可覆盖当前 Core 的状态。消息必须同时绑定当前 child；ready 还需匹配启动 generation。
    if (this.core !== child || this.generation !== expectedGeneration || this.coreTerminated) return;
    const parsed = coreMessageSchema.safeParse(raw);
    if (!parsed.success || this.state === "stop-failed") return;
    const message = parsed.data;
    // 只有停机等待者能消费确认；普通监听器不能用错代 ACK 重置心跳或改写状态。
    if (message.type === "shutdown-ack") return;
    if (this.state === "stopping" && message.type !== "fatal" &&
        message.type !== "task-activity" && message.type !== "heartbeat") return;
    if (message.type === "ready") {
      // ready 只对当前 starting 的 Core 有效；stopping/stopped/stop-failed 阶段的迟到消息
      // 不能复活已经收口或进入不确定终态的 Supervisor。
      if (message.generation !== expectedGeneration || this.state !== "starting" || this.serverRootLost ||
          this.coreFatalMessage !== undefined || child.killed || child.connected === false) return;
      clearTimeout(this.restartReadyTimer);
      this.state = "ready";
      this.host = message.host;
      this.port = message.port;
      this.generation = message.generation;
      this.startedAt = Date.now();
      this.coreVersion = message.version;
      this.coreReleaseId = message.releaseId;
      this.watchCoreLiveness(child);
      log.info("server core ready", {
        host: this.host,
        port: this.port,
        generation: this.generation,
      });
    } else if (message.type === "heartbeat" || message.type === "task-activity") {
      this.runningTaskCount = message.runningTaskCount;
      this.runningTasks = message.runningTasks;
      log.debug("core activity snapshot", {
        type: message.type,
        runningTaskCount: message.runningTaskCount,
      });
    } else if (message.type === "fatal") {
      this.coreFatalMessage = message.message;
      this.lastExitReason = message.message;
      log.error("server core reported fatal error", { message: message.message });
    } else if (message.type === "exit") {
      this.lastExitReason = this.coreFatalMessage ?? message.reason;
      log.info("server core reported exit", { reason: message.reason });
    }
    this.coreSilentPeriods = 0;
    void this.persistStatusSnapshot();
  }

  private watchCoreLiveness(child: ChildProcess): void {
    // Bug 原因（ZCT-2113570821476302848）：Core 的事件循环被同步工作占满后，进程仍在，但不发 heartbeat、
    // 不响应握手，也执行不了 JS 层的 SIGTERM 处理。Supervisor 只在 Core 退出时才走 crash budget，
    // status 一直报 ready，Desktop 回退的 serve --daemon 也只复用同一端口，设备只能人工 kill -9。
    // 修复：ready 后按 heartbeat 周期计数，连续 N 个周期没有任何 IPC 消息就 SIGKILL，由既有的退出
    // 处理按崩溃重启。只计周期、不比较时钟：Supervisor 自身被挂起时检查不执行，不会把挂起时长算成沉默。
    if (this.coreLivenessTimer) clearInterval(this.coreLivenessTimer);
    const generation = this.generation;
    const timer = setInterval(() => {
      if (this.core !== child || this.generation !== generation || this.state !== "ready" || this.serverRootLost) return;
      this.coreSilentPeriods += 1;
      if (this.coreSilentPeriods < CORE_UNRESPONSIVE_HEARTBEAT_PERIODS) return;
      // 沉默不能推翻已知活动，更新探测也不得借活性检查绕过条件停机。
      if (this.runningTaskCount > 0 || this.lifecycleOperation) {
        if (this.coreSilentPeriods === CORE_UNRESPONSIVE_HEARTBEAT_PERIODS) {
          log.warn("unresponsive Core retained during work or lifecycle operation", { generation });
        }
        return;
      }
      clearInterval(timer);
      this.coreLivenessTimer = undefined;
      const silentMs = this.coreSilentPeriods * CORE_HEARTBEAT_INTERVAL_MS;
      this.coreFatalMessage = `core unresponsive: no IPC message for ${silentMs}ms`;
      log.warn("server core unresponsive, sending SIGKILL", {
        pid: child.pid,
        generation: this.generation,
        silentMs,
      });
      try {
        if (!child.kill("SIGKILL")) throw new Error("SIGKILL was not delivered");
      } catch (error) {
        if (this.core !== child || this.generation !== generation) return;
        this.state = "stop-failed";
        this.lastExitReason = `${this.coreFatalMessage}: ${updateErrorMessage(error)}`.slice(0, 500);
        void this.persistStatusSnapshot();
      }
    }, CORE_HEARTBEAT_INTERVAL_MS);
    timer.unref();
    this.coreLivenessTimer = timer;
  }

  private clearCoreScopedStatus(): void {
    clearTimeout(this.restartReadyTimer);
    this.restartReadyTimer = undefined;
    if (this.coreLivenessTimer) clearInterval(this.coreLivenessTimer);
    this.coreLivenessTimer = undefined;
    this.coreSilentPeriods = 0;
    this.host = null;
    this.port = null;
    this.startedAt = null;
    this.runningTaskCount = 0;
    this.runningTasks = undefined;
    this.coreVersion = undefined;
    this.coreReleaseId = undefined;
    this.coreFatalMessage = undefined;
  }

  private async handleControl(request: ControlRequest): Promise<unknown> {
    switch (request.command) {
      case "ping":
        return { protocolVersion: SERVER_CLI_PROTOCOL_VERSION };
      case "status":
        return this.status();
      case "running-tasks":
        return this.runningTasks ?? null;
      case "runtime-identity":
        return this.runtimeIdentity();
      case "stop":
        this.startAcknowledgedLifecycleOperation("stop", () =>
          this.stopInternal("control request"),
        );
        return { stopping: true };
      case "prepare-update":
        return {
          status: this.runningTaskCount ? "blocked" : "ready",
          runningTaskCount: this.runningTaskCount,
        };
      case "apply-update":
        return await this.runLifecycleOperation("update", () =>
          this.applyUpdate(request.force === true),
        );
      case "prepare-uninstall":
        return {
          status: this.runningTaskCount ? "blocked" : "ready",
          runningTaskCount: this.runningTaskCount,
        };
      case "confirm-uninstall":
        if (request.confirmation !== "DELETE")
          throw new Error("Uninstall confirmation must be DELETE");
        // Bug 修复：spec 要求 uninstall 前检查运行任务（R2-CLI-10）。旧实现只有
        // prepare-uninstall 会返回 blocked 却没有任何调用方消费它，confirm-uninstall
        // 直接停 Core 删数据，运行中的任务会被无提示中断。这里在最后防线上强制 guard，
        // 有运行任务时返回结构化错误并保持原状态。
        if (this.runningTaskCount > 0) {
          throw new Error(
            `Cannot uninstall while ${this.runningTaskCount} task(s) are running; stop the server first`,
          );
        }
        return this.confirmMaintenanceStop();
      case "stop-for-update":
        return this.confirmMaintenanceStop(request);
    }
  }

  private confirmMaintenanceStop(
    handoff?: Extract<ControlRequest, { command: "stop-for-update" }>,
  ): Promise<{ uninstalled: true } | { stoppedForUpdate: true; generation: number }> {
    const core = this.core;
    const generation = this.generation;
    const kind = handoff ? "update" : "uninstall";
    // 不能在确认空闲前回成功，也不能在回包前关闭控制连接。整个过程仍占用同一生命周期门。
    return new Promise((resolve, reject) => {
      const operation = this.runLifecycleOperation(kind, async () => {
        // apply-update 已让候选接单。即使路径、PID 或版本相同，也不能沿用旧代的空闲证明。
        if (handoff && (!core || handoff.supervisorPid !== process.pid ||
            handoff.generation !== generation || handoff.version !== this.activeRelease?.version ||
            handoff.releaseId !== this.activeRelease?.releaseId)) {
          throw new Error("Server ownership or release changed before update handoff");
        }
        if (this.starting || this.serverRootLost || this.state === "stop-failed" ||
            (core && !(await this.stopForMaintenance(kind, core, generation, false)))) {
          if (handoff) {
            throw new ControlRequestError(
              SOURCE_SERVER_UPDATE_RUNNING_TASKS_ERROR_CODE,
              "Server Core is busy or shutdown is unconfirmed; daemon handoff was not started",
              false,
            );
          }
          throw new Error("Cannot uninstall while Server Core is busy or shutdown is unconfirmed");
        }
        if (this.core || this.generation !== generation || this.serverRootLost) {
          throw new Error(`Server Core changed while preparing ${kind}`);
        }
        this.state = "stopping";
        resolve(handoff ? { stoppedForUpdate: true, generation } : { uninstalled: true });
        await new Promise<void>((resume) => setImmediate(resume));
        await this.finishStop(kind);
      });
      void operation.catch((error) => {
        log.error(`${kind} could not stop server`, error);
        reject(error);
      });
    });
  }

  private runLifecycleOperation<T>(
    kind: LifecycleOperationKind,
    operation: () => Promise<T>,
  ): Promise<T> {
    this.assertLifecycleOperationCanStart(kind);
    const active = this.lifecycleOperation;
    if (active) {
      return active.promise as Promise<T>;
    }
    const promise = Promise.resolve().then(operation);
    this.lifecycleOperation = { kind, promise };
    void promise.then(
      () => {
        if (this.lifecycleOperation?.promise === promise) this.lifecycleOperation = undefined;
      },
      () => {
        if (this.lifecycleOperation?.promise === promise) this.lifecycleOperation = undefined;
      },
    );
    return promise;
  }

  private startAcknowledgedLifecycleOperation(
    kind: LifecycleOperationKind,
    operation: () => Promise<unknown>,
  ): void {
    // ack 型请求也必须在回包前检查 gate；后台 Promise 再 reject 会让客户端误以为
    // stop/uninstall 已受理，实际却只在 Supervisor 日志里留下冲突。
    this.assertLifecycleOperationCanStart(kind);
    const started = this.runLifecycleOperation(kind, async () => {
      // control response 必须先写回原 socket；直接关闭 control server 会与 dispatch 互等。
      await new Promise<void>((resolve) => setImmediate(resolve));
      return await operation();
    });
    void started.catch((error: unknown) => {
      log.error(`lifecycle operation ${kind} failed`, error);
    });
  }

  private assertLifecycleOperationCanStart(kind: LifecycleOperationKind): void {
    const active = this.lifecycleOperation;
    if (!active || (kind === "stop" && active.kind === "stop")) return;
    throw new ControlRequestError(
      "operation-in-progress",
      `Lifecycle operation ${active.kind} is already in progress`,
      true,
    );
  }
}
