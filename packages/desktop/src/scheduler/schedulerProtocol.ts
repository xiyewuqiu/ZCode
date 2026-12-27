// Scheduler 与 Main 的私有 parentPort 协议。Main 将物理请求绑定到目标 Host 进程对象和 dispatchId，
// 再转换为 Host 通道的 CronRun；不能仅凭 runId 或进程号认领回包。
import type { ModelSelection } from "@zcode/shared";

/** 请求、撤销和回执须匹配完整三元组；计划退避重试沿用 runId。 */
interface DispatchKey {
  runId: string;
  /** 认领台账的尝试号：计划首轮为 0，手动首轮为 1。 */
  expectedAttempt: number;
  /** 当前 scheduler 内递增的物理投递序号，不是业务执行 ID。 */
  requestSeq: number;
}

/** scheduler → main */
export type SchedulerToMainMessage =
  | (DispatchKey & {
      type: "cron-dispatch-request";
      automationId: string;
      prompt: string;
      targetTaskId?: string;
      modelSelection?: ModelSelection;
      mode?: string;
      workspacePath: string;
      workspaceIdentity?: string;
      projectId?: string | null;
      hostId?: string;
      additionalDirectories?: string[];
    })
  // 只摘除已失效的物理路由，不发送停止输入，也不合成失败。
  | (DispatchKey & { type: "cron-dispatch-cancel" })
  | {
      type: "scheduler-log";
      level: "info" | "warn" | "error";
      message: string;
    };

/** main → scheduler */
export type MainToSchedulerMessage =
  | (DispatchKey & {
      type: "cron-dispatch-result";
      /** 成功仅表示已准入或排队，不代表执行成功。 */
      ok: boolean;
      taskId?: string;
      sessionId?: string;
      error?: string;
      /** 失败但缺少可信分类时按结果未知处理，不自动重发。 */
      failureKind?: "transient" | "permanent";
    })
  | {
      // 停止接单，等待认领和结算，按投递状态收尾后关库。
      type: "scheduler-dispose";
    }
  | {
      // 请求尽快扫描，不指定执行目标。automationId 只用于关联日志。
      type: "scheduler-wake";
      automationId: string;
    };
