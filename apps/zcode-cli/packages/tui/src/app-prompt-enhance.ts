import { randomUUID } from "node:crypto";
import type { PromptEnhanceRequest } from "@zcode/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { DraftAttachment, Message } from "./app-model.js";
import type { TuiPromptEnhancerService } from "./types.js";

export const PROMPT_ENHANCE_COMMAND = "/enhance";

/** 最近对话上下文只带最后几条非空文本消息，避免把整条转写塞进增强请求。 */
const RECENT_MESSAGE_LIMIT = 6;
const RECENT_MESSAGE_MAX_CHARS = 4_000;

export type PromptEnhanceCopy = {
  cancelled: string;
  completed: string;
  empty: string;
  failed: (message: string) => string;
  status: string;
  unavailable: string;
};

const EN_PROMPT_ENHANCE_COPY: PromptEnhanceCopy = {
  cancelled: "Prompt enhancement cancelled.",
  completed: "Prompt enhanced.",
  empty: "Type a prompt before enhancing it.",
  failed: (message) => (message ? `Prompt enhancement failed: ${message}` : "Prompt enhancement failed."),
  status: "Enhancing prompt... (Esc to cancel)",
  unavailable: "Prompt enhancement is not available in this client.",
};

const ZH_PROMPT_ENHANCE_COPY: PromptEnhanceCopy = {
  cancelled: "已取消提示词增强。",
  completed: "提示词已增强。",
  empty: "请先输入提示词再增强。",
  failed: (message) => (message ? `提示词增强失败：${message}` : "提示词增强失败。"),
  status: "正在增强提示词...（Esc 取消）",
  unavailable: "当前客户端不可用提示词增强。",
};

export function promptEnhanceCopy(locale?: string): PromptEnhanceCopy {
  return locale?.toLowerCase().startsWith("zh") ? ZH_PROMPT_ENHANCE_COPY : EN_PROMPT_ENHANCE_COPY;
}

/**
 * 解析 `/enhance` 提交值。
 *
 * - `/enhance <text>` → `<text>`：斜杠命令把参数当作要增强的草稿。
 * - `/enhance` → `""`：草稿为空时由调用方给出提示，不能把命令本身发给模型。
 * - 非 `/enhance` → `undefined`：走原有提交路径。
 */
export function parsePromptEnhanceCommand(value: string): string | undefined {
  const trimmed = value.trim();
  if (!/^\/enhance(?:\s|$)/iu.test(trimmed)) return undefined;
  return trimmed.slice(PROMPT_ENHANCE_COMMAND.length).trim();
}

type ActiveEnhancement = {
  originalText: string;
  requestId: string;
  streamedText: string;
};

/** 草稿回填的合并窗口：逐 token setDraftValue 会让 TUI 每帧重排整段草稿。 */
const DRAFT_FLUSH_INTERVAL_MS = 80;

export type PromptEnhancementController = {
  cancel: () => void;
  enhancing: boolean;
  start: (draftOverride?: string) => Promise<void>;
  statusText: string | undefined;
};

type UsePromptEnhancementInput = {
  draftAttachmentsRef: MutableRefObject<DraftAttachment[]>;
  draftRef: MutableRefObject<string>;
  locale?: string;
  messages: readonly Message[];
  service?: TuiPromptEnhancerService;
  setDraftValue: (value: string) => void;
  setStatus: Dispatch<SetStateAction<string>>;
  workspacePath?: string;
};

/**
 * 把草稿交给共享 Prompt Enhancer，按 delta 事件回填输入框。
 *
 * 唯一 owner 是这里的 `activeRef`：取消或错误后清空 requestId，迟到的 delta/done
 * 不会覆盖用户之后输入的内容；完成时也绝不自动提交。
 */
export function usePromptEnhancement({
  draftAttachmentsRef,
  draftRef,
  locale,
  messages,
  service,
  setDraftValue,
  setStatus,
  workspacePath,
}: UsePromptEnhancementInput): PromptEnhancementController {
  const copy = useMemo(() => promptEnhanceCopy(locale), [locale]);
  const activeRef = useRef<ActiveEnhancement | undefined>(undefined);
  const [enhancing, setEnhancing] = useState(false);
  const [statusText, setStatusText] = useState<string | undefined>();
  /**
   * 待回填的草稿定时器。
   *
   * 为什么合并：流式期间每个 delta 都 setDraftValue 会让整段草稿每帧重排（长文本直接卡死）；
   * 这里只把文本累积到 active.streamedText，按 ~80ms 一帧回填，done/cancel 时立即 flush。
   */
  const draftFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearDraftFlushTimer = useCallback(() => {
    if (draftFlushTimerRef.current === null) return;
    clearTimeout(draftFlushTimerRef.current);
    draftFlushTimerRef.current = null;
  }, []);

  const flushDraft = useCallback(() => {
    clearDraftFlushTimer();
    const active = activeRef.current;
    if (!active) return;
    setDraftValue(active.streamedText);
  }, [clearDraftFlushTimer, setDraftValue]);

  /** 进度事件之前是被丢弃的；现在用它更新状态行（hop / 工具名 / 查询都进状态栏）。 */
  const buildProgressStatus = useCallback(
    (event: { hop?: number; maxHops?: number; toolName?: string; query?: string }) => {
      const parts: string[] = [copy.status];
      if (event.hop !== undefined && event.maxHops !== undefined) {
        parts.push(`${event.hop}/${event.maxHops}`);
      }
      if (event.toolName) parts.push(event.toolName);
      if (event.query) parts.push(event.query.slice(0, 40));
      return parts.join(" · ");
    },
    [copy.status],
  );

  const settle = useCallback(
    (outcome: "done" | "error" | "cancel", text?: string, message?: string) => {
      const active = activeRef.current;
      if (!active) return;
      activeRef.current = undefined;
      clearDraftFlushTimer();
      setEnhancing(false);
      setStatusText(undefined);
      if (outcome === "done") {
        setDraftValue(text ?? active.streamedText);
        setStatus(copy.completed);
        return;
      }
      // 取消与错误都必须逐字恢复增强前的文本（含 @mention 占位符），不能只清空。
      setDraftValue(active.originalText);
      setStatus(outcome === "cancel" ? copy.cancelled : copy.failed(message ?? ""));
    },
    [clearDraftFlushTimer, copy, setDraftValue, setStatus],
  );

  const cancel = useCallback(() => {
    const active = activeRef.current;
    if (!active) return;
    activeRef.current = undefined;
    clearDraftFlushTimer();
    setEnhancing(false);
    setStatusText(undefined);
    try {
      service?.cancel(active.requestId);
    } catch {
      // 取消失败是服务侧问题；输入框仍需恢复，不能因异常打断用户编辑。
    }
    setDraftValue(active.originalText);
    setStatus(copy.cancelled);
  }, [clearDraftFlushTimer, copy.cancelled, service, setDraftValue, setStatus]);

  useEffect(() => {
    if (!service) return undefined;
    let subscription: ReturnType<TuiPromptEnhancerService["onDidEnhanceEvent"]> | undefined;
    try {
      subscription = service.onDidEnhanceEvent((event) => {
        const active = activeRef.current;
        if (!active || event.requestId !== active.requestId) return;
        switch (event.type) {
          case "started":
            break;
          case "progress":
            // 之前这里被整段丢弃，用户只能看到一条不变的 "Enhancing prompt..."。
            setStatusText(buildProgressStatus(event));
            break;
          case "delta": {
            active.streamedText += event.text;
            if (draftFlushTimerRef.current !== null) break;
            draftFlushTimerRef.current = setTimeout(() => {
              draftFlushTimerRef.current = null;
              const current = activeRef.current;
              if (!current) return;
              setDraftValue(current.streamedText);
            }, DRAFT_FLUSH_INTERVAL_MS);
            break;
          }
          case "done":
            settle("done", event.text);
            break;
          case "error":
            settle("error", undefined, event.message);
            break;
        }
      });
    } catch {
      // 订阅失败等价于能力不可用；不要让 TUI 在挂载期崩溃。
      return undefined;
    }
    return () => {
      clearDraftFlushTimer();
      if (!subscription) return;
      if (typeof subscription === "function") subscription();
      else subscription.dispose();
    };
  }, [buildProgressStatus, clearDraftFlushTimer, service, settle, setDraftValue]);

  const start = useCallback(
    async (draftOverride?: string) => {
      if (activeRef.current) return;
      if (!service) {
        setStatus(copy.unavailable);
        return;
      }
      if (!workspacePath) {
        setStatus(copy.unavailable);
        return;
      }
      const draft = draftOverride ?? draftRef.current;
      if (draft.trim().length === 0) {
        setStatus(copy.empty);
        return;
      }
      const requestId = randomUUID();
      const focusFiles = draftAttachmentsRef.current.flatMap((attachment) =>
        attachment.type === "file" && draft.includes(attachment.placeholder)
          ? [attachment.path]
          : [],
      );
      const recentMessages = collectRecentMessages(messages);
      const request: PromptEnhanceRequest = {
        requestId,
        workspacePath,
        draft,
        ...(focusFiles.length > 0 ? { focusFiles } : {}),
        ...(recentMessages.length > 0 ? { recentMessages } : {}),
        ...(locale ? { locale } : {}),
      };
      activeRef.current = { originalText: draft, requestId, streamedText: "" };
      // `/enhance <text>` 提交时先把命令本身从输入框移除，显示真正被增强的草稿。
      setDraftValue(draft);
      setEnhancing(true);
      setStatusText(copy.status);
      setStatus(copy.status);
      try {
        await service.enhance(request);
      } catch (error) {
        if (activeRef.current?.requestId === requestId) {
          settle(
            "error",
            undefined,
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    },
    [
      copy.empty,
      copy.status,
      copy.unavailable,
      draftAttachmentsRef,
      draftRef,
      locale,
      messages,
      service,
      setDraftValue,
      setStatus,
      settle,
      workspacePath,
    ],
  );

  return { cancel, enhancing, start, statusText };
}

function collectRecentMessages(
  messages: readonly Message[],
): NonNullable<PromptEnhanceRequest["recentMessages"]> {
  const recent: NonNullable<PromptEnhanceRequest["recentMessages"]> = [];
  for (const message of messages) {
    const text = message.content.trim();
    if (!text) continue;
    if (message.role === "user") {
      recent.push({ role: "user", text: text.slice(0, RECENT_MESSAGE_MAX_CHARS) });
    } else if (message.role === "agent") {
      recent.push({ role: "assistant", text: text.slice(0, RECENT_MESSAGE_MAX_CHARS) });
    }
  }
  return recent.slice(-RECENT_MESSAGE_LIMIT);
}
