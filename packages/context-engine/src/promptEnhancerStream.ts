/**
 * Prompt Enhancer 的流式分发工具：token 增量合并 + 兜底分块。
 *
 * 为什么单独成文件：`promptEnhancerCore.ts` 已顶到架构门禁的 800 行上限，
 * 而"多久发一帧"是传输层关注点，与策略路由/证据追踪无关。
 * 对外仍从 `promptEnhancerCore.ts` 转出，`index.ts` 的 `export *` 无需改动。
 */

export function splitEnhanceStreamChunks(text: string): string[] {
  const characters = Array.from(text);
  if (characters.length === 0) return [];
  const targetCount = Math.min(6, Math.max(3, Math.ceil(characters.length / 320)));
  const count = Math.min(targetCount, characters.length);
  const baseSize = Math.floor(characters.length / count);
  const remainder = characters.length % count;
  const chunks: string[] = [];
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    const size = baseSize + (index < remainder ? 1 : 0);
    chunks.push(characters.slice(offset, offset + size).join(""));
    offset += size;
  }
  return chunks;
}

/** 流式增量合并窗口：约一帧（16ms），既保留"打字"手感又不会每个 token 都过一遍 IPC。 */
export const PROMPT_ENHANCE_DELTA_FLUSH_MS = 16;

export interface EnhanceDeltaCoalescer {
  /** 追加一段增量；是否立刻发出去由合并窗口决定。 */
  push(text: string): void;
  /** 立刻把缓冲区发出去（done/error/cancel 前必须调用，保证最终文本不丢）。 */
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
 * 语义保证：`flush()` 一定把剩余文本发完，`done.text` 仍是权威终稿，任何路径都不丢字符。
 */
export function createEnhanceDeltaCoalescer(options: {
  emit: (text: string) => void;
  intervalMs?: number;
}): EnhanceDeltaCoalescer {
  const intervalMs = options.intervalMs ?? PROMPT_ENHANCE_DELTA_FLUSH_MS;
  let buffer = "";
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!buffer) return;
    const chunk = buffer;
    buffer = "";
    options.emit(chunk);
  };

  return {
    push(text: string): void {
      if (!text) return;
      buffer += text;
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        if (!buffer) return;
        const chunk = buffer;
        buffer = "";
        options.emit(chunk);
      }, intervalMs);
      // Node 宿主里未清理的 16ms 定时器不应拖住进程退出。
      (timer as unknown as { unref?: () => void }).unref?.();
    },
    flush,
    dispose(): void {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      buffer = "";
    },
    pendingChars(): number {
      return buffer.length;
    },
  };
}
