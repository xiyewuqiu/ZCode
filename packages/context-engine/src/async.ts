import { setImmediate as setImmediateAsync } from "node:timers/promises";

/** 让出事件循环，避免长时间同步扫描阻塞调用方（索引是低优先级后台工作）。 */
export function yieldToEventLoop(): Promise<void> {
  return setImmediateAsync();
}

/**
 * 有界并发 map，保持结果顺序与输入一致。
 * 某个任务返回 null 时对应槽位保留 null，调用方据此区分“被跳过”和“失败”。
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R | null>,
): Promise<(R | null)[]> {
  const results: (R | null)[] = new Array(items.length).fill(null);
  if (items.length === 0) {
    return results;
  }

  const width = Math.min(Math.max(1, Math.floor(concurrency)), items.length);
  let cursor = 0;

  const run = async (): Promise<void> => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) {
        return;
      }
      const item = items[index];
      if (item === undefined) {
        continue;
      }
      results[index] = await worker(item, index);
      // 每处理一小批就回到事件循环，保证扫描期间宿主仍能处理输入。
      if ((index & 15) === 0) {
        await yieldToEventLoop();
      }
    }
  };

  await Promise.all(Array.from({ length: width }, () => run()));
  return results;
}
