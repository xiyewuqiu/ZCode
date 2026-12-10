/**
 * 输入框提示词增强的 UI 状态机（V2）：
 *
 * - 只写 composer 编辑器（LexicalChatInputHandle.setText）和本 hook 的临时状态；
 * - 不提交消息、不修改附件、不碰会话运行态；
 * - 事件先订阅再调用 enhance，支持流式进度（progress）、真流式 delta、引用证据与对比还原。
 */
import { useCallback, useContext, useEffect, useRef, useState, type RefObject } from "react";
import type {
  PromptEnhanceModePreference,
  PromptEnhanceProgressStage,
  PromptEnhanceResultMetadata,
  PromptEnhanceStreamEvent,
} from "@zcode/shared";
import type { LexicalChatInputHandle } from "@/LexicalChatInput.js";
import { GitStatusRepositoryContext } from "@/hooks/useGitRepository.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import {
  buildUncommittedGitSummary,
  type LiveComposerEnhanceContext,
} from "@/v4/composer/promptEnhanceLiveContext.js";

/** 每个 composer 最多保留最近 10 次成功增强前的原稿。 */
export const PROMPT_ENHANCE_SNAPSHOT_LIMIT = 10;

interface DisposableSubscription {
  dispose(): void;
}

export interface PromptEnhanceModelSelection {
  providerId: string;
  modelId: string;
}

export interface PromptEnhanceProgressState {
  stage: PromptEnhanceProgressStage;
  message: string;
  hop?: number;
  maxHops?: number;
  toolName?: string;
  query?: string;
}

export interface PromptEnhanceComparison {
  original: string;
  enhanced: string;
}

export interface UsePromptEnhanceParams {
  /** composer 是否允许使用增强（禁用态、编辑历史消息态为 false）。 */
  enabled: boolean;
  /** 当前草稿是否有可增强的正文；由 Composer 的 textPresence 驱动。 */
  draftAvailable: boolean;
  workspacePath: string;
  /** workspace + draft scope 身份；变化时清空快照并取消进行中的增强。 */
  scopeKey: string;
  inputApiRef: RefObject<LexicalChatInputHandle | null>;
  textRef: RefObject<string>;
  enhancerModel: PromptEnhanceModelSelection | null;
  locale?: string;
  /** 按需读取当前附件、代码评论选区与最近对话窗口的回调。 */
  getLiveContext?: (draft: string) => LiveComposerEnhanceContext;
}

export interface PromptEnhanceController {
  streaming: boolean;
  canEnhance: boolean;
  error: string | null;
  snapshotCount: number;
  modePreference: PromptEnhanceModePreference;
  progress: PromptEnhanceProgressState | null;
  lastMetadata: PromptEnhanceResultMetadata | null;
  lastComparison: PromptEnhanceComparison | null;
  setModePreference: (mode: PromptEnhanceModePreference) => void;
  start: () => void;
  cancel: () => void;
  restoreLatest: () => void;
  dismissComparison: () => void;
  dismissError: () => void;
  clearSnapshots: () => void;
  handleEditorTextChange: (value: string) => void;
}

function formatEnhanceFailure(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim()) {
    return cause.message.trim();
  }
  const text = String(cause ?? "").trim();
  return text || "prompt_enhance_failed";
}

export function usePromptEnhance({
  enabled,
  draftAvailable,
  workspacePath,
  scopeKey,
  inputApiRef,
  textRef,
  enhancerModel,
  locale,
  getLiveContext,
}: UsePromptEnhanceParams): PromptEnhanceController {
  const services = useOptionalServices();
  const service = services?.promptEnhancerService ?? null;
  const gitRepository = useContext(GitStatusRepositoryContext);
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [snapshotCount, setSnapshotCount] = useState(0);
  const [modePreference, setModePreference] = useState<PromptEnhanceModePreference>("auto");
  const [progress, setProgress] = useState<PromptEnhanceProgressState | null>(null);
  const [lastMetadata, setLastMetadata] = useState<PromptEnhanceResultMetadata | null>(null);
  const [lastComparison, setLastComparison] = useState<PromptEnhanceComparison | null>(null);
  const streamingRef = useRef(false);
  const requestIdRef = useRef<string | null>(null);
  const activeServiceRef = useRef<typeof service>(null);
  const subscriptionRef = useRef<DisposableSubscription | null>(null);
  const originalTextRef = useRef("");
  const streamTextRef = useRef("");
  // 程序化 setText 也会触发 onChange；只有与预期文本不一致的变更才是用户编辑。
  const expectedTextRef = useRef<string | null>(null);
  const snapshotsRef = useRef<string[]>([]);
  const scopeKeyRef = useRef(scopeKey);
  const serviceRef = useRef(service);
  const getLiveContextRef = useRef(getLiveContext);
  getLiveContextRef.current = getLiveContext;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const disposeSubscription = useCallback(() => {
    subscriptionRef.current?.dispose();
    subscriptionRef.current = null;
  }, []);

  const writeEditorText = useCallback(
    (text: string) => {
      expectedTextRef.current = text;
      inputApiRef.current?.setText(text);
    },
    [inputApiRef],
  );

  const updateSnapshotCount = useCallback(() => {
    if (!mountedRef.current) return;
    setSnapshotCount(snapshotsRef.current.length);
  }, []);

  const pushSnapshot = useCallback(
    (text: string) => {
      const next = [...snapshotsRef.current, text];
      snapshotsRef.current = next.slice(-PROMPT_ENHANCE_SNAPSHOT_LIMIT);
      updateSnapshotCount();
    },
    [updateSnapshotCount],
  );

  const abortCurrent = useCallback(
    (options: { restore: boolean; popSnapshot: boolean; error?: string | null }) => {
      const requestId = requestIdRef.current;
      requestIdRef.current = null;
      streamingRef.current = false;
      expectedTextRef.current = null;
      disposeSubscription();
      if (requestId) {
        try {
          activeServiceRef.current?.cancel(requestId);
        } catch (cause) {
          logger.warn("[prompt-enhance] 取消增强失败", {
            error: cause instanceof Error ? cause.message : String(cause),
          });
        }
      }
      activeServiceRef.current = null;
      if (options.popSnapshot && snapshotsRef.current.length > 0) {
        snapshotsRef.current.pop();
        updateSnapshotCount();
      }
      if (options.restore) {
        writeEditorText(originalTextRef.current);
      }
      if (mountedRef.current) {
        setStreaming(false);
        setProgress(null);
        if (options.error !== undefined) setError(options.error);
      }
    },
    [disposeSubscription, updateSnapshotCount, writeEditorText],
  );

  const failCurrent = useCallback(
    (message: string) => {
      if (!requestIdRef.current) return;
      abortCurrent({ restore: true, popSnapshot: true, error: message });
    },
    [abortCurrent],
  );

  const start = useCallback(() => {
    if (!enabled || !draftAvailable || streamingRef.current) return;
    if (!workspacePath.trim()) return;
    const draft = inputApiRef.current?.getMarkdown() ?? textRef.current;
    if (!draft.trim()) return;
    if (!service) {
      setError("prompt_enhance_service_unavailable");
      return;
    }

    setError(null);
    setProgress(null);
    const requestId = crypto.randomUUID();
    requestIdRef.current = requestId;
    activeServiceRef.current = service;
    originalTextRef.current = draft;
    streamTextRef.current = "";
    expectedTextRef.current = draft;
    pushSnapshot(draft);
    streamingRef.current = true;
    setStreaming(true);

    try {
      subscriptionRef.current = service.onDidEnhanceEvent((event: PromptEnhanceStreamEvent) => {
        if (requestIdRef.current !== requestId) return;
        switch (event.type) {
          case "started":
            return;
          case "progress": {
            if (mountedRef.current) {
              setProgress({
                stage: event.stage,
                message: event.message,
                ...(event.hop !== undefined ? { hop: event.hop } : {}),
                ...(event.maxHops !== undefined ? { maxHops: event.maxHops } : {}),
                ...(event.toolName ? { toolName: event.toolName } : {}),
                ...(event.query ? { query: event.query } : {}),
              });
            }
            return;
          }
          case "delta": {
            streamTextRef.current += event.text;
            writeEditorText(streamTextRef.current);
            return;
          }
          case "done": {
            const finalText = event.text.trim() ? event.text : streamTextRef.current;
            if (!finalText.trim()) {
              failCurrent("prompt_enhance_empty");
              return;
            }
            writeEditorText(finalText);
            requestIdRef.current = null;
            activeServiceRef.current = null;
            streamingRef.current = false;
            expectedTextRef.current = null;
            disposeSubscription();
            if (mountedRef.current) {
              setStreaming(false);
              setProgress(null);
              setLastMetadata(event.metadata ?? null);
              setLastComparison({ original: originalTextRef.current, enhanced: finalText });
            }
            return;
          }
          case "error":
            failCurrent(event.message || "prompt_enhance_failed");
            return;
        }
      });
    } catch (cause) {
      failCurrent(formatEnhanceFailure(cause));
      return;
    }

    try {
      const liveContext = getLiveContextRef.current?.(draft);
      const gitSummary = buildUncommittedGitSummary(gitRepository?.state);
      void service
        .enhance({
          requestId,
          workspacePath,
          draft,
          mode: modePreference,
          enhancerModel: enhancerModel
            ? { providerId: enhancerModel.providerId, modelId: enhancerModel.modelId }
            : null,
          ...(locale ? { locale } : {}),
          ...(liveContext?.focusFiles ? { focusFiles: liveContext.focusFiles } : {}),
          ...(liveContext?.selection ? { selection: liveContext.selection } : {}),
          ...(liveContext?.recentMessages ? { recentMessages: liveContext.recentMessages } : {}),
          ...(gitSummary ? { gitSummary } : {}),
        })
        .catch((cause) => {
          failCurrent(formatEnhanceFailure(cause));
        });
    } catch (cause) {
      failCurrent(formatEnhanceFailure(cause));
    }
  }, [
    disposeSubscription,
    draftAvailable,
    enabled,
    enhancerModel,
    failCurrent,
    gitRepository,
    inputApiRef,
    locale,
    modePreference,
    pushSnapshot,
    service,
    textRef,
    workspacePath,
    writeEditorText,
  ]);

  const cancel = useCallback(() => {
    if (!requestIdRef.current) return;
    abortCurrent({ restore: true, popSnapshot: true, error: null });
  }, [abortCurrent]);

  const restoreLatest = useCallback(() => {
    if (streamingRef.current) return;
    const previous = snapshotsRef.current.pop();
    if (previous === undefined) return;
    updateSnapshotCount();
    writeEditorText(previous);
    setError(null);
    setLastComparison(null);
    setLastMetadata(null);
  }, [updateSnapshotCount, writeEditorText]);

  const dismissComparison = useCallback(() => {
    setLastComparison(null);
    setLastMetadata(null);
  }, []);

  const dismissError = useCallback(() => setError(null), []);

  const clearSnapshots = useCallback(() => {
    if (snapshotsRef.current.length === 0) return;
    snapshotsRef.current = [];
    updateSnapshotCount();
    setLastComparison(null);
    setLastMetadata(null);
  }, [updateSnapshotCount]);

  const handleEditorTextChange = useCallback(
    (value: string) => {
      if (value.length === 0) {
        clearSnapshots();
      }
      if (!streamingRef.current) return;
      if (value === expectedTextRef.current) return;
      abortCurrent({ restore: false, popSnapshot: false, error: null });
    },
    [abortCurrent, clearSnapshots],
  );

  useEffect(() => {
    if (scopeKeyRef.current === scopeKey) return;
    scopeKeyRef.current = scopeKey;
    abortCurrent({ restore: false, popSnapshot: false, error: null });
    snapshotsRef.current = [];
    updateSnapshotCount();
    setError(null);
    setLastComparison(null);
    setLastMetadata(null);
  }, [abortCurrent, scopeKey, updateSnapshotCount]);

  useEffect(() => {
    if (serviceRef.current === service) return;
    serviceRef.current = service;
    abortCurrent({ restore: false, popSnapshot: false, error: null });
    snapshotsRef.current = [];
    updateSnapshotCount();
    setError(null);
    setLastComparison(null);
    setLastMetadata(null);
  }, [abortCurrent, service, updateSnapshotCount]);

  useEffect(
    () => () => {
      const requestId = requestIdRef.current;
      requestIdRef.current = null;
      streamingRef.current = false;
      disposeSubscription();
      if (!requestId) return;
      try {
        activeServiceRef.current?.cancel(requestId);
      } catch {
        // 卸载路径只做 best-effort 清理。
      } finally {
        activeServiceRef.current = null;
      }
    },
    [disposeSubscription],
  );

  return {
    streaming,
    canEnhance:
      enabled && draftAvailable && Boolean(workspacePath.trim()) && Boolean(service) && !streaming,
    error,
    snapshotCount,
    modePreference,
    progress,
    lastMetadata,
    lastComparison,
    setModePreference,
    start,
    cancel,
    restoreLatest,
    dismissComparison,
    dismissError,
    clearSnapshots,
    handleEditorTextChange,
  };
}
