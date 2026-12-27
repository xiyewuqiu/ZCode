import type { SessionsIndexPublisher } from "./sessions-index-publisher.js";

const GATEWAY_DISPOSED_FAULT = "fault.gateway.disposed";

interface IndexOpening {
  operation: () => Promise<SessionsIndexPublisher>;
  result: ReturnType<typeof Promise.withResolvers<SessionsIndexPublisher>>;
}

/**
 * sessions-index publisher 的 workspace 级生命周期边界：同键异步操作串行，dispose 后禁止回写。
 * gateway 只负责构造/投影；并发等待、失败后重试与销毁代际统一收敛在这里。
 */
export class SessionsIndexPublisherRegistry {
  private readonly publishers = new Map<string, SessionsIndexPublisher>();
  private readonly openings = new Map<string, IndexOpening[]>();
  private disposed = false;

  get(workspaceId: string): SessionsIndexPublisher | undefined {
    return this.publishers.get(workspaceId);
  }

  set(workspaceId: string, publisher: SessionsIndexPublisher): void {
    // 冷读返回后 gateway 才会调用 set；已销毁时该候选不能遗留可提交的 outbox。
    if (this.disposed) {
      publisher.dispose();
      throw new Error(GATEWAY_DISPOSED_FAULT);
    }
    const previous = this.publishers.get(workspaceId);
    if (previous !== publisher) previous?.dispose();
    this.publishers.set(workspaceId, publisher);
  }

  keys(): IterableIterator<string> {
    return this.publishers.keys();
  }

  ensureActive(): void {
    if (this.disposed) throw new Error(GATEWAY_DISPOSED_FAULT);
  }

  async runExclusive(
    workspaceId: string,
    operation: () => Promise<SessionsIndexPublisher>,
  ): Promise<SessionsIndexPublisher> {
    this.ensureActive();
    // operation 在首次 await 之前就能同步回入。先占队首，避免两个冷读同时成为 owner。
    const result = Promise.withResolvers<SessionsIndexPublisher>();
    const queue = this.openings.get(workspaceId) ?? [];
    queue.push({ operation, result });
    if (queue.length === 1) {
      this.openings.set(workspaceId, queue);
      void this.drain(workspaceId, queue);
    }
    return result.promise;
  }

  private async drain(workspaceId: string, queue: IndexOpening[]): Promise<void> {
    while (queue.length) {
      const { operation, result } = queue[0]!;
      try {
        const publisher = await operation();
        const owner = this.publishers.get(workspaceId);
        // 不可取消的 store 读可能晚于销毁或换代；不能把旧请求直接绑定到接任者。
        if (this.disposed || (owner && owner !== publisher)) {
          publisher.dispose();
          result.reject(new Error(GATEWAY_DISPOSED_FAULT));
        } else {
          result.resolve(publisher);
        }
      } catch (error) {
        // 只拒绝本次读取，下一次仍有机会从 store 恢复。
        result.reject(error);
      }
      queue.shift();
    }
    this.openings.delete(workspaceId);
  }

  dispose(): void {
    this.disposed = true;
    for (const queue of this.openings.values()) {
      for (const { result } of queue) result.reject(new Error(GATEWAY_DISPOSED_FAULT));
      queue.length = 0;
    }
    this.openings.clear();
    // 仅清 Map 不会作废 gateway outbox 已持有的 reservation。
    for (const publisher of this.publishers.values()) publisher.dispose();
    this.publishers.clear();
  }
}
