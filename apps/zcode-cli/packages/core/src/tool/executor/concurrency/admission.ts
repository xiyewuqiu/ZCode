import type { ToolConcurrencyResource } from "../../concurrency-policy.js";
import type { ExecutableToolCall, ToolEntry } from "../../types.js";
import type { ToolConcurrencyLease } from "./coordinator.js";
import { resourceFor } from "./planning.js";

export type AcquireToolLease = (
  resource: ToolConcurrencyResource,
  signal?: AbortSignal,
) => Promise<ToolConcurrencyLease>;

/** 每次调用只持有一张票；在飞数量、FIFO 和背压始终由同一个 coordinator 管理。 */
export class ToolCallAdmission {
  private handlerRunning = false;
  private settled = false;

  constructor(
    private readonly ownerLimit: number,
    private readonly acquire: AcquireToolLease,
    private resource: ToolConcurrencyResource,
    private lease: ToolConcurrencyLease,
    private readonly admissionSignal?: AbortSignal,
  ) {}

  async useEntry(tool: ExecutableToolCall, entry: ToolEntry, signal?: AbortSignal): Promise<boolean> {
    const actual = resourceFor(tool, entry, this.ownerLimit);
    if (actual.key === this.resource.key && actual.capacity === this.resource.capacity &&
      actual.isolation === this.resource.isolation) {
      return !signal?.aborted;
    }
    // 同名工具也可能从本地控制槽切到共享预算。先退整票再排队，沿用本批工作区和实际模型。
    this.lease.release();
    const waiting = signal && this.admissionSignal && signal !== this.admissionSignal
      ? AbortSignal.any([signal, this.admissionSignal])
      : signal ?? this.admissionSignal;
    try {
      this.lease = await this.acquire(actual, waiting);
      this.resource = actual;
      return !waiting?.aborted;
    } catch (error) {
      if (waiting?.aborted) return false;
      throw error;
    }
  }

  guard(handler: ToolEntry["handler"]): ToolEntry["handler"] {
    return async (input, context) => {
      // executeWithTimeout 能先返回取消/超时结果，不能把它误当成底层 handler 已经退出。
      this.handlerRunning = true;
      try {
        return await handler(input, context);
      } finally {
        this.handlerRunning = false;
        if (this.settled) this.lease.release();
      }
    };
  }

  release(): void {
    this.settled = true;
    if (!this.handlerRunning) this.lease.release();
  }
}
