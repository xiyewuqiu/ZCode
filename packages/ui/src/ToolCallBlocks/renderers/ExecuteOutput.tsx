import { useLayoutEffect, useRef, useState } from "react";
import { logger } from "@/logger.js";
import { ScrollFadeViewport } from "@/components/ui/scroll-fade-viewport.js";

export function ExecuteOutput({
  text,
  running,
  truncated,
}: {
  text: string;
  running: boolean;
  /**
   * 修复原因（2026-12-20）：CLI 在 buildToolOutput（projection-rows.ts:204）按 head/tail
   * 各 32K 截断，并把 `{ totalBytes, ref }` 放进 output.truncated；但 UI 侧只把它塞进
   * toolCall.raw.outputTruncated 后无人读取——用户看到中间被 `…` 吃掉的输出，既没有
   * 「已截断」说明，也没有取回全文的入口，比"看不到"更糟的是"看不出自己没看全"。
   * 这里先把事实显示出来（原始大小），全文取回通道另行接入。
   */
  truncated?: { totalBytes: number; ref: string };
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const previousTop = useRef(0);
  const hasStreamed = useRef(running);
  const [frozen, setFrozen] = useState<string | null>(null);
  const following = frozen === null;
  const display = frozen ?? text;

  useLayoutEffect(() => {
    if (running) hasStreamed.current = true;
    if (!hasStreamed.current || !following || !scroll.current) return;
    scroll.current.scrollTop = scroll.current.scrollHeight;
    // 程序吸底后记录浏览器实际位置，避免尾窗变短时把程序滚动误判为上滚。
    previousTop.current = scroll.current.scrollTop;
  }, [display, following, running]);

  return (
    <ScrollFadeViewport
      ref={scroll}
      data-testid="bash-output-scroll"
      data-following={following}
      // 原预览与结果的高度上限不同且不吸底；共用五行上限，短内容自适应，结束时保留阅读状态。
      className="min-w-0 max-w-full max-h-[5lh] flex-none overflow-auto leading-5"
      tabIndex={0}
      onScroll={(event) => {
        const el = event.currentTarget;
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 8;
        if (hasStreamed.current && following && el.scrollTop < previousTop.current && !atBottom) {
          setFrozen(display);
          logger.debug("Bash output following changed", { following: false });
        } else if (!following && atBottom) {
          setFrozen(null);
          logger.debug("Bash output following changed", { following: true });
        }
        previousTop.current = el.scrollTop;
      }}
    >
      <pre
        data-testid={running ? "bash-output-preview-full" : "bash-result-output"}
        className="whitespace-pre-wrap break-words font-mono text-ui-base leading-5 text-foreground-subtle"
      >
        {display}
      </pre>
      {truncated ? (
        <div
          data-testid="bash-output-truncated"
          className="sticky bottom-0 -mx-1 border-t border-border bg-panel px-1 py-1 font-sans text-ui-sm text-foreground-subtlest"
        >
          输出已截断，原始大小 {formatByteSize(truncated.totalBytes)}
        </div>
      ) : null}
    </ScrollFadeViewport>
  );
}

/** 人类可读的字节数；与 CLI 侧 resultBudget 的 originalBytes 口径一致（1024 进制）。 */
function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
