/**
 * Prompt Enhancer 的流式分发工具：合并真实增量；兼容只返回整包的生成端。
 *
 * 为什么单独成文件：`promptEnhancerCore.ts` 已顶到架构门禁的 800 行上限，
 * 而"多久发一帧"是传输层关注点，与策略路由/证据追踪无关。
 * 对外仍从 `promptEnhancerCore.ts` 转出，`index.ts` 的 `export *` 无需改动。
 */

export function splitEnhanceStreamChunks(text: string): string[] {
  // 旧生成端只返回整包，人工切片会伪造流式进度、拉长取消窗口。保留数组接口，只交付一包预览。
  return text ? [text] : [];
}

/** 流式增量合并窗口：约一帧（16ms），既保留"打字"手感又不会每个 token 都过一遍 IPC。 */
export const PROMPT_ENHANCE_DELTA_FLUSH_MS = 16;

export interface EnhanceDeltaCoalescer {
  /** 追加一段增量；是否立刻发出去由合并窗口决定。 */
  push(text: string): void;
  /** 成功时在 done 前发完最后一帧预览；失败和取消只 dispose，不补发。 */
  flush(): void;
  /** 丢弃未发出的增量（取消/卸载路径；此时已有更权威的恢复文本）。 */
  dispose(): void;
  /** 尚未发出的字符数；仅用于测试与诊断。 */
  pendingChars(): number;
}

/**
 * 把模型 token 级增量合并成 ~16ms 一帧的分发。
 *
 * 为什么必须合并：流式输出每秒可能数百个 delta，逐个跨进程 emit 会让 renderer
 * 每秒重渲染数百次（这正是"长文本增强卡死"的一半原因）；合并后 UI 侧每帧最多一次更新。
 * 合并器只持有预览缓冲；终态由请求所有者提交一次，只有引用守卫后的 done.text 是权威正文。
 */
export function createEnhanceDeltaCoalescer(options: {
  emit: (text: string) => void;
  intervalMs?: number;
}): EnhanceDeltaCoalescer {
  const intervalMs = options.intervalMs ?? PROMPT_ENHANCE_DELTA_FLUSH_MS;
  let buffer = "";
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let failure: { error: unknown } | undefined;

  const discard = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    buffer = "";
  };

  const deliver = (): void => {
    // emit 可同步重入取消或 flush，必须先摘下本帧，避免重复投递。
    const chunk = buffer;
    discard();
    if (disposed || failure || !chunk) return;
    try {
      options.emit(chunk);
    } catch (error) {
      // 定时器在 enhance 的 try/catch 之外。保留首次异常并停发，交由 owner 在 done 前
      // 的同步 flush 走既有 error 路径；若监听器已同步取消，不能再补发第二个终态。
      discard();
      if (!disposed) failure = { error };
    }
  };

  return {
    push(text: string): void {
      if (disposed || failure || !text) return;
      buffer += text;
      if (timer !== null) return;
      timer = setTimeout(deliver, intervalMs);
      // Node 宿主里未清理的 16ms 定时器不应拖住进程退出。
      (timer as unknown as { unref?: () => void }).unref?.();
    },
    flush(): void {
      deliver();
      if (failure) throw failure.error;
    },
    dispose(): void {
      // 仅清空定时器挡不住底层模型迟到的 delta；取消后禁止重新排帧。
      disposed = true;
      failure = undefined;
      discard();
    },
    pendingChars(): number {
      return buffer.length;
    },
  };
}
