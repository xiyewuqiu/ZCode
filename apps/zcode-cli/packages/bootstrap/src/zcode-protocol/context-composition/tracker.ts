// 上下文组成的变更通知：apps/zcode-cli/docs/design/v2/model/context-composition.md §3.4。
import {
  V4_NOTIFICATIONS,
  v4ConversationContextCompositionChangedSchema,
  type ContextCompositionChangedEvent,
} from "@zcode/shared/zcode-protocol-v4";
import type { AgentRuntime } from "@zcode/core";
import type { ZCodeProtocolAgentServerContext } from "../server-types.js";

/** 按协议 server 和会话维护修订号，重建会话记录不重置；新 server 从 0 开始。 */
export class ContextCompositionRevisionTracker {
  private readonly revisions = new Map<string, number>();
  private readonly pending = new Set<string>();

  constructor(private readonly emit: (event: ContextCompositionChangedEvent) => void) {}

  /** 当前修订号；从未变化过的会话为 0。 */
  revision(sessionId: string): number {
    return this.revisions.get(sessionId) ?? 0;
  }

  /** 首次变更同步递增；只合并本次通知微任务运行前的后续变更，不覆盖整个事件循环。 */
  markChanged(sessionId: string): void {
    if (this.pending.has(sessionId)) return;
    this.pending.add(sessionId);
    this.revisions.set(sessionId, this.revision(sessionId) + 1);
    queueMicrotask(() => {
      this.pending.delete(sessionId);
      this.emit(
        v4ConversationContextCompositionChangedSchema.parse({
          sessionId,
          revision: this.revision(sessionId),
        }),
      );
    });
  }
}

/** 每个协议 server 一份 tracker，挂在 context 上，跨会话 record 的重建存活。 */
export function getContextCompositionTracker(
  context: Pick<ZCodeProtocolAgentServerContext, "contextCompositionTracker" | "notify">,
): ContextCompositionRevisionTracker {
  context.contextCompositionTracker ??= new ContextCompositionRevisionTracker((params) =>
    context.notify({ method: V4_NOTIFICATIONS.conversationContextCompositionChanged, params }),
  );
  return context.contextCompositionTracker;
}

/** 会话 record 建立时接线：runtime 的组成变更 → tracker。返回取消订阅函数。 */
export function subscribeSessionContextComposition(
  context: Pick<ZCodeProtocolAgentServerContext, "contextCompositionTracker" | "notify">,
  sessionId: string,
  runtime: Partial<Pick<AgentRuntime, "subscribeContextCompositionChanged">> | undefined,
): () => void {
  // 没有变更订阅能力的 runtime 不接线，仍返回可安全调用的清理函数。
  if (typeof runtime?.subscribeContextCompositionChanged !== "function") return () => {};
  const tracker = getContextCompositionTracker(context);
  return runtime.subscribeContextCompositionChanged(() => tracker.markChanged(sessionId));
}
