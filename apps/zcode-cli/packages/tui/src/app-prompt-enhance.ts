import { randomUUID } from "node:crypto";
import type {
  PromptEnhanceIndexStatus,
  PromptEnhanceRequest,
  PromptEnhanceResultMetadata,
  PromptEnhanceStreamEvent,
} from "@zcode/shared";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { DraftAttachment, Message } from "./app-model.js";
import { displayWidth } from "./app-terminal-width.js";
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
  index: Record<PromptEnhanceIndexStatus, string>;
  status: string;
  unavailable: string;
};

const EN_PROMPT_ENHANCE_COPY: PromptEnhanceCopy = {
  cancelled: "Prompt enhancement cancelled.",
  completed: "Prompt enhanced.",
  empty: "Type a prompt before enhancing it.",
  failed: (message) => (message ? `Prompt enhancement failed: ${message}` : "Prompt enhancement failed."),
  index: {
    index_disabled: "index disabled", building: "index building", partial: "partial index",
    unavailable: "index unavailable", empty: "empty index",
  },
  status: "Enhancing prompt... (Esc to cancel)",
  unavailable: "Prompt enhancement is not available in this client.",
};

const ZH_PROMPT_ENHANCE_COPY: PromptEnhanceCopy = {
  cancelled: "已取消提示词增强。",
  completed: "提示词已增强。",
  empty: "请先输入提示词再增强。",
  failed: (message) => (message ? `提示词增强失败：${message}` : "提示词增强失败。"),
  index: {
    index_disabled: "索引未启用", building: "索引构建中", partial: "索引不完整",
    unavailable: "索引不可用", empty: "索引为空",
  },
  status: "正在增强提示词...（Esc 取消）",
  unavailable: "当前客户端不可用提示词增强。",
};

export function promptEnhanceCopy(locale?: string): PromptEnhanceCopy {
  return locale?.toLowerCase().startsWith("zh") ? ZH_PROMPT_ENHANCE_COPY : EN_PROMPT_ENHANCE_COPY;
}

type EvidenceStatus = Pick<PromptEnhanceResultMetadata,
  "indexStatus" | "externalRetrievalStatus" | "strippedCitationCount" | "strippedExternalUrlCount">;

export function formatEnhancementResultStatus(locale?: string, metadata?: EvidenceStatus): string {
  const copy = promptEnhanceCopy(locale);
  const zh = copy === ZH_PROMPT_ENHANCE_COPY;
  const parts = [copy.completed];
  const external = metadata?.externalRetrievalStatus;
  if (external && external !== "used") {
    const reasons = { empty: "无结果", unavailable: "不可用", failed: "失败", timeout: "超时", cancelled: "已取消" };
    parts.push(zh ? `外部检索${reasons[external]}` : `external retrieval: ${external}`);
  }
  const removed = (metadata?.strippedCitationCount ?? 0) + (metadata?.strippedExternalUrlCount ?? 0);
  if (removed > 0) parts.push(zh ? `已移除 ${removed} 处未核实引用` : `unverified references removed: ${removed}`);
  if (metadata?.indexStatus) parts.push(copy.index[metadata.indexStatus]);
  return parts.join(" · ");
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
  requestId: string;
  service: TuiPromptEnhancerService;
  workspacePath: string;
  draft: string;
  cancel: () => void;
};

const PREVIEW_FLUSH_INTERVAL_MS = 80;
const PREVIEW_MAX_CHARS = 2_048;
const PROGRESS_MAX_CHARS = 40;

/** 只读预览从末尾按终端列宽截取，单行长文本和多行文本都能看见最新的增量。 */
export function promptEnhancePreviewTail(text: string, columns: number): string {
  const chars = Array.from(text.replace(/\s+/gu, " ").trimEnd());
  let start = chars.length;
  let remaining = Math.max(0, columns - 2);
  while (start > 0) {
    remaining -= displayWidth(chars[start - 1]!);
    if (remaining < 0) break;
    start -= 1;
  }
  return `${start > 0 ? "… " : ""}${chars.slice(start).join("")}`;
}

export type PromptEnhancementController = {
  cancel: () => boolean;
  enhancing: boolean;
  isActive: () => boolean;
  previewText: string;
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
 * 增量只进入只读预览；输入框保留原稿与附件，只有当前请求的非空 done 才回填一次。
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
  const [previewText, setPreviewText] = useState("");
  // 窄终端没有侧栏。终稿降级提示复用只读预览行，首次编辑后清掉，不进入可提交的正文。
  const noticeDraft = useRef<string | undefined>(undefined);
  const [statusText, setStatusText] = useState<string | undefined>();
  // 键盘事件可能在 React 提交前连发，Esc 和 Enter 都必须查询同步 owner，而不是上一帧的状态。
  const isActive = useCallback(() => activeRef.current !== undefined, []);
  const cancel = useCallback(() => {
    const active = activeRef.current;
    if (!active) return false;
    active.cancel();
    return true;
  }, []);

  // 只有换服务、换工作区或卸载才撤销原请求；locale、进度和外部回调变化不能重订阅并误取消。
  useLayoutEffect(() => () => {
    const active = activeRef.current;
    if (active && active.service === service && active.workspacePath === workspacePath) active.cancel();
  }, [service, workspacePath]);

  useLayoutEffect(() => {
    // 历史召回、粘贴等非键入变化也属于用户接管，不能覆盖新草稿。
    const active = activeRef.current;
    if (active && draftRef.current !== active.draft) active.cancel();
    if (noticeDraft.current !== undefined && noticeDraft.current !== draftRef.current) {
      noticeDraft.current = undefined;
      setPreviewText("");
    }
  });

  const buildProgressStatus = useCallback(
    (event: Extract<PromptEnhanceStreamEvent, { type: "progress" }>) => {
      const parts: string[] = [copy.status];
      if (event.hop !== undefined && event.maxHops !== undefined) {
        parts.push(`${event.hop}/${event.maxHops}`);
      }
      if (event.toolName) parts.push(event.toolName);
      // 索引降级和上下文收集通常没有工具名或跳数，不应把这些阶段投影成同一个等待标签。
      const detail = event.query || (parts.length === 1 ? event.message : "");
      if (detail) parts.push(detail.replace(/\s+/gu, " ").slice(0, PROGRESS_MAX_CHARS));
      return parts.join(" · ");
    },
    [copy.status],
  );

  const start = useCallback(
    async (draftOverride?: string) => {
      if (activeRef.current) return;
      if (!service || !workspacePath?.trim()) {
        setStatus(copy.unavailable);
        return;
      }
      const draft = draftOverride ?? parsePromptEnhanceCommand(draftRef.current) ?? draftRef.current;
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
      // 一次请求持有自己的订阅、计时器和草稿快照，不能让旧帧或迟到 reject 读取下一轮的 active。
      let subscription: ReturnType<TuiPromptEnhancerService["onDidEnhanceEvent"]>;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let streamed = "";
      const active: ActiveEnhancement = {
        requestId, service, workspacePath, draft,
        cancel() {
          if (activeRef.current !== active) return;
          // 先撤销本地写权限再调用 cancel；服务可能同步发 error，甚至触发下一次增强。
          settle(copy.cancelled);
          try {
            service.cancel(requestId);
          } catch {
            // 远端取消失败也不能阻断原稿恢复和下一次输入。
          }
        },
      };
      const settle = (status: string, text?: string) => {
        if (activeRef.current !== active) return;
        activeRef.current = undefined;
        if (timer !== undefined) clearTimeout(timer);
        setPreviewText("");
        setStatusText(undefined);
        // 草稿没有接收过 delta，取消/失败只撤掉预览，不能重写光标、附件或用户接管后的输入。
        if (draftRef.current === active.draft) {
          if (text !== undefined) {
            setDraftValue(text);
            if (status !== copy.completed) {
              noticeDraft.current = text;
              setPreviewText(status);
            }
          }
          setStatus(status);
        } else {
          setStatus((current) => current === copy.status ? copy.cancelled : current);
        }
        try {
          if (typeof subscription === "function") subscription();
          else subscription.dispose();
        } catch {
          // 连接已断开时仍须完成本地结算；残留回调会被 owner 校验挡住。
        }
      };
      const flushPreview = () => {
        timer = undefined;
        if (activeRef.current !== active) return;
        if (draftRef.current !== active.draft) return active.cancel();
        setPreviewText(streamed);
      };
      try {
        subscription = service.onDidEnhanceEvent((event) => {
          if (activeRef.current !== active || event.requestId !== active.requestId) return;
          switch (event.type) {
            case "started":
              return;
            case "progress":
              setStatusText(buildProgressStatus(event));
              return;
            case "delta":
              streamed = (streamed + event.text).slice(-PREVIEW_MAX_CHARS);
              timer ??= setTimeout(flushPreview, PREVIEW_FLUSH_INTERVAL_MS);
              return;
            case "done": {
              if (!event.text?.trim()) return settle(copy.failed(""));
              settle(formatEnhancementResultStatus(locale, event.metadata), event.text);
              return;
            }
            case "error":
              settle(event.message === "cancelled" ? copy.cancelled : copy.failed(event.message));
              return;
          }
        });
      } catch {
        // 不能接收终态时不提交，否则输入框将永久停在增强中。
        setStatus(copy.unavailable);
        return;
      }
      noticeDraft.current = undefined;
      setPreviewText("");
      activeRef.current = active;
      // `/enhance <text>` 提交时先把命令本身从输入框移除，显示真正被增强的草稿。
      if (draftRef.current !== draft) setDraftValue(draft);
      setStatusText(copy.status);
      setStatus(copy.status);
      try {
        await service.enhance(request);
      } catch (error) {
        if (activeRef.current === active) {
          settle(copy.failed(error instanceof Error ? error.message : String(error)));
        }
      }
    },
    [
      buildProgressStatus,
      copy,
      draftAttachmentsRef,
      draftRef,
      locale,
      messages,
      service,
      setDraftValue,
      setStatus,
      workspacePath,
    ],
  );

  return { cancel, enhancing: statusText !== undefined, isActive, previewText, start, statusText };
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
