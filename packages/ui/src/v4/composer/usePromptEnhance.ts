/**
 * 输入框提示词增强的 UI 状态机（V3，对齐 Augment 的"单次透明改写"）。
 *
 * 关键决策（M6，修复长文本增强卡死）：
 * - 流式期间**绝不写编辑器**：`delta` 只进 ref + 节流后的 `previewText`，
 *   预览走 Composer 上方的只读浮层。旧实现每个 token 都 `setText`，
 *   而 `setText` 会清空并重建整棵 Lexical 文档，20k 字时是 O(n²) 的同步重排。
 * - `done` 只做一次写入（`setTextWithPluginMentions`），一次增强 = 一步撤销。
 * - 取消/失败用增强前的草稿快照恢复（`editorStateJson` 优先），正文与 mention 节点逐字还原。
 * - 不再用 "期望文本" 比对来判定用户接管：流式期间编辑器文本根本不该变，
 *   所以任何 onChange 都是真实用户输入，直接停止增强并保留用户内容。
 */
import { useCallback, useContext, useEffect, useRef, useState, type RefObject } from "react";
import type {
  PromptEnhanceModePreference,
  PromptEnhanceProgressStage,
  PromptEnhanceRequest,
  PromptEnhanceResultMetadata,
  PromptEnhanceStreamEvent,
} from "@zcode/shared";
import type { V4ComposerDraft } from "@/v4/composer/composerDraftStore.js";
import type { LexicalChatInputHandle } from "@/LexicalChatInput.js";
import { GitStatusRepositoryContext } from "@/hooks/useGitRepository.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { shouldExposeE2EStoreBridge } from "@/lib/e2eStoreBridge.js";
import { logger } from "@/logger.js";
import {
  buildUncommittedGitSummary,
  type LiveComposerEnhanceContext,
} from "@/v4/composer/promptEnhanceLiveContext.js";

/** 每个 composer 最多保留最近 10 次成功增强前的原稿。 */
export const PROMPT_ENHANCE_SNAPSHOT_LIMIT = 10;

/**
 * 预览文本的节流窗口：约一帧。
 *
 * 为什么不更长：预览要跟得上"在打字"的手感；为什么不更短：每个 delta 都 setState
 * 等于把服务侧的合并白做了，20k 字时仍然会打满一帧。
 */
export const PROMPT_ENHANCE_PREVIEW_FLUSH_MS = 80;

/**
 * 预览文本只保留尾部 N 个字符。
 *
 * 为什么截断：预览是 20k 字的滚动窗口，把全文塞进 DOM 每 80ms 重排一次照样会掉帧；
 * 用户实际看的是"正在生成什么"，尾部才是信息所在。
 */
export const PROMPT_ENHANCE_PREVIEW_MAX_CHARS = 2_400;

/** 时间线最多保留的进度条目；超出的从中间丢弃，保留首尾（起因 + 当前）。 */
const PROMPT_ENHANCE_TIMELINE_LIMIT = 24;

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

/** 进度时间线条目：与 `progress` 事件一一对应，附加自增 id 供列表 key 使用。 */
export interface PromptEnhanceTimelineEntry extends PromptEnhanceProgressState {
  id: number;
}

export interface PromptEnhanceComparison {
  original: string;
  enhanced: string;
}

/**
 * 增强前的草稿快照。
 *
 * `editorStateJson` 是逐字恢复（含 mention 节点）的唯一权威；`mention` 只是
 * 结构化兜底（编辑器尚未序列化时仍能按预填语义恢复）。
 */
export type PromptEnhanceDraftSnapshot = Pick<
  V4ComposerDraft,
  "text" | "editorStateJson" | "mention"
>;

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
  /**
   * 读取增强前草稿快照；Composer 传入 `snapshotDraftOfEditor`（含 editorStateJson）。
   * 缺省时退化为纯文本快照。
   */
  getDraftSnapshot?: () => PromptEnhanceDraftSnapshot | null;
  /**
   * 用快照恢复编辑器；Composer 传入 `restorePersistedComposerDraftIntoInput`
   * （setEditorStateJson → setMention → setText）。缺省时退化为 `setText(snapshot.text)`。
   */
  restoreDraftSnapshot?: (snapshot: PromptEnhanceDraftSnapshot) => void;
}

export interface PromptEnhanceController {
  streaming: boolean;
  canEnhance: boolean;
  error: string | null;
  snapshotCount: number;
  modePreference: PromptEnhanceModePreference;
  progress: PromptEnhanceProgressState | null;
  /** 节流后的流式预览正文（只读浮层用；绝不用来写编辑器）。 */
  previewText: string;
  /** 进度时间线（hop / 工具名 / 查询 / 阶段），按到达顺序追加。 */
  timeline: readonly PromptEnhanceTimelineEntry[];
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

function previewTail(text: string): string {
  if (text.length <= PROMPT_ENHANCE_PREVIEW_MAX_CHARS) return text;
  return text.slice(text.length - PROMPT_ENHANCE_PREVIEW_MAX_CHARS);
}

function appendTimelineEntry(
  entries: readonly PromptEnhanceTimelineEntry[],
  next: PromptEnhanceTimelineEntry,
): PromptEnhanceTimelineEntry[] {
  const appended = [...entries, next];
  if (appended.length <= PROMPT_ENHANCE_TIMELINE_LIMIT) return appended;
  // 头部是"从哪一步开始"，尾部是"现在在干什么"；缺中间比缺两端损失小。
  const head = appended.slice(0, 2);
  const tail = appended.slice(appended.length - (PROMPT_ENHANCE_TIMELINE_LIMIT - 2));
  return [...head, ...tail];
}

/**
 * E2E 合成增强器计划：真实模型无法稳定产出 20k 字 / 3000 delta，
 * 而流式性能回归只需要"同样的到达节奏 + 同样的总量"。
 */
export interface PromptEnhanceSyntheticPlan {
  totalChars: number;
  deltaCount: number;
  /** 每一拍的间隔；缺省 4ms，3000 delta 约 1.2s 走完。 */
  tickIntervalMs?: number;
  /** 每拍发出的 delta 数；缺省按 deltaCount/300 估算。 */
  deltasPerTick?: number;
}

interface PromptEnhanceE2EBridge {
  installSyntheticService: (plan: PromptEnhanceSyntheticPlan) => boolean;
}

declare global {
  interface Window {
    __zcodePromptEnhanceE2E?: PromptEnhanceE2EBridge;
  }
}

/** 生成一段"像真的"的长提示词：多行、含锚点，便于同时验证引用与换行。 */
function buildSyntheticEnhanceText(totalChars: number): string {
  const lines = [
    "目标：在不改变会话协议的前提下重构 composer 草稿恢复链路。",
    "定位：@packages/ui/src/v4/ConversationComposer.tsx:951-1010 是唯一快照 owner。",
    "约束：mention 节点必须存活；一次增强只产生一步撤销记录。",
    "验收：20k 字流式期间编辑器文本不变，maxLongTask < 200ms。",
  ];
  const block = lines.join("\n");
  const repeat = Math.max(1, Math.ceil(totalChars / (block.length + 1)));
  return `${Array.from({ length: repeat }, () => block).join("\n")}`.slice(0, totalChars);
}

/**
 * 构建合成增强器（仅在 E2E 门禁打开时安装）。
 *
 * 为什么装在服务访问器上而不是绕过 hook：这样 start/delta/done/cancel、
 * 快照、预览节流、单次 commit 全部走生产路径，测的才是真实状态机。
 */
function createSyntheticPromptEnhancerService(plan: PromptEnhanceSyntheticPlan) {
  const listeners = new Set<(event: PromptEnhanceStreamEvent) => void>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const emit = (event: PromptEnhanceStreamEvent): void => {
    for (const listener of listeners) listener(event);
  };
  const clear = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return {
    onDidEnhanceEvent(listener: (event: PromptEnhanceStreamEvent) => void) {
      listeners.add(listener);
      return {
        dispose: () => {
          listeners.delete(listener);
        },
      };
    },
    async enhance(request: PromptEnhanceRequest): Promise<void> {
      const requestId = request.requestId;
      const finalText = buildSyntheticEnhanceText(plan.totalChars);
      const deltaCount = Math.max(1, plan.deltaCount);
      const chunkSize = Math.ceil(finalText.length / deltaCount);
      const chunks: string[] = [];
      for (let index = 0; index < finalText.length; index += chunkSize) {
        chunks.push(finalText.slice(index, index + chunkSize));
      }
      const deltasPerTick = Math.max(1, plan.deltasPerTick ?? Math.ceil(chunks.length / 300));
      const tickIntervalMs = plan.tickIntervalMs ?? 4;
      emit({ requestId, type: "started" });
      emit({
        requestId,
        type: "progress",
        stage: "collecting_context",
        message: "Synthetic E2E stream: collecting anchors",
      });
      emit({
        requestId,
        type: "progress",
        stage: "agentic_hop",
        hop: 1,
        maxHops: 4,
        toolName: "read_symbol_slice",
        query: "ConversationComposer.tsx",
        message: "Synthetic E2E stream: hop 1/4",
      });
      let cursor = 0;
      await new Promise<void>((resolve) => {
        const pump = (): void => {
          timer = null;
          const slice = chunks.slice(cursor, cursor + deltasPerTick);
          cursor += slice.length;
          for (const text of slice) emit({ requestId, type: "delta", text });
          if (cursor < chunks.length) {
            timer = setTimeout(pump, tickIntervalMs);
            return;
          }
          emit({ requestId, type: "done", text: finalText });
          resolve();
        };
        timer = setTimeout(pump, tickIntervalMs);
      });
    },
    cancel(requestId: string): void {
      clear();
      emit({ requestId, type: "error", message: "cancelled" });
    },
  };
}

function installSyntheticPromptEnhancerService(
  services: unknown,
  plan: PromptEnhanceSyntheticPlan,
): boolean {
  if (!services || typeof services !== "object") return false;
  try {
    // 服务访问器是渲染进程注入的普通对象；这里只覆盖增强服务，其它服务保持原样。
    Object.defineProperty(services, "promptEnhancerService", {
      configurable: true,
      enumerable: true,
      value: createSyntheticPromptEnhancerService(plan),
    });
    return true;
  } catch (cause) {
    logger.warn("[prompt-enhance] 安装 E2E 合成增强器失败", {
      error: cause instanceof Error ? cause.message : String(cause),
    });
    return false;
  }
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
  getDraftSnapshot,
  restoreDraftSnapshot,
}: UsePromptEnhanceParams): PromptEnhanceController {
  const services = useOptionalServices();
  const service = services?.promptEnhancerService ?? null;
  const gitRepository = useContext(GitStatusRepositoryContext);
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [snapshotCount, setSnapshotCount] = useState(0);
  const [modePreference, setModePreference] = useState<PromptEnhanceModePreference>("auto");
  const [progress, setProgress] = useState<PromptEnhanceProgressState | null>(null);
  const [previewText, setPreviewText] = useState("");
  const [timeline, setTimeline] = useState<readonly PromptEnhanceTimelineEntry[]>([]);
  const [lastMetadata, setLastMetadata] = useState<PromptEnhanceResultMetadata | null>(null);
  const [lastComparison, setLastComparison] = useState<PromptEnhanceComparison | null>(null);
  const streamingRef = useRef(false);
  const requestIdRef = useRef<string | null>(null);
  const activeServiceRef = useRef<typeof service>(null);
  const subscriptionRef = useRef<DisposableSubscription | null>(null);
  const originalSnapshotRef = useRef<PromptEnhanceDraftSnapshot>({ text: "" });
  const streamTextRef = useRef("");
  /** 预览发布的节流句柄（rAF 优先，退化为 setTimeout）。 */
  const previewFrameRef = useRef<number | null>(null);
  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timelineIdRef = useRef(0);
  const snapshotsRef = useRef<PromptEnhanceDraftSnapshot[]>([]);
  const scopeKeyRef = useRef(scopeKey);
  const serviceRef = useRef(service);
  const getLiveContextRef = useRef(getLiveContext);
  getLiveContextRef.current = getLiveContext;
  // 快照读写通过 ref 调用，避免每次 render 的新闭包把 start/cancel 的依赖打穿。
  const getDraftSnapshotRef = useRef(getDraftSnapshot);
  getDraftSnapshotRef.current = getDraftSnapshot;
  const restoreDraftSnapshotRef = useRef(restoreDraftSnapshot);
  restoreDraftSnapshotRef.current = restoreDraftSnapshot;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // ── E2E 长文本流式驱动（仅 VITE_ZCODE_E2E_STORE_BRIDGE=1 时暴露）──
  // 与 __zcodeTransportDelayE2E / store bridge 同一门禁；生产构建里这个分支不注册任何东西。
  useEffect(() => {
    if (!shouldExposeE2EStoreBridge() || !services) return undefined;
    window.__zcodePromptEnhanceE2E = {
      installSyntheticService: (plan) => installSyntheticPromptEnhancerService(services, plan),
    };
    return () => {
      delete window.__zcodePromptEnhanceE2E;
    };
  }, [services]);

  const disposeSubscription = useCallback(() => {
    subscriptionRef.current?.dispose();
    subscriptionRef.current = null;
  }, []);

  const cancelPreviewPublish = useCallback(() => {
    if (previewFrameRef.current !== null) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(previewFrameRef.current);
      }
      previewFrameRef.current = null;
    }
    if (previewTimerRef.current !== null) {
      clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
  }, []);

  /**
   * 发布一帧预览：rAF 优先（跟得上渲染节奏），没有 rAF 的环境退化为 80ms 定时器。
   * 只写 preview state，绝不碰编辑器。
   */
  const schedulePreviewPublish = useCallback(() => {
    if (previewFrameRef.current !== null || previewTimerRef.current !== null) return;
    const publish = () => {
      previewFrameRef.current = null;
      previewTimerRef.current = null;
      if (!mountedRef.current) return;
      setPreviewText(previewTail(streamTextRef.current));
    };
    if (typeof requestAnimationFrame === "function") {
      previewFrameRef.current = requestAnimationFrame(publish);
      return;
    }
    previewTimerRef.current = setTimeout(publish, PROMPT_ENHANCE_PREVIEW_FLUSH_MS);
  }, []);

  /**
   * 恢复快照：优先用 Composer 注入的 `restorePersistedComposerDraftIntoInput`
   * （setEditorStateJson → setMention → setText），保证 mention 节点存活；
   * 没有注入时退化为纯文本写入。
   */
  const restoreSnapshot = useCallback(
    (snapshot: PromptEnhanceDraftSnapshot) => {
      const restore = restoreDraftSnapshotRef.current;
      if (restore) {
        restore(snapshot);
        return;
      }
      inputApiRef.current?.setText(snapshot.text);
    },
    [inputApiRef],
  );

  const updateSnapshotCount = useCallback(() => {
    if (!mountedRef.current) return;
    setSnapshotCount(snapshotsRef.current.length);
  }, []);

  const pushSnapshot = useCallback(
    (snapshot: PromptEnhanceDraftSnapshot) => {
      const next = [...snapshotsRef.current, snapshot];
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
      disposeSubscription();
      cancelPreviewPublish();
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
        restoreSnapshot(originalSnapshotRef.current);
      }
      streamTextRef.current = "";
      if (mountedRef.current) {
        setStreaming(false);
        setProgress(null);
        setPreviewText("");
        setTimeline([]);
        if (options.error !== undefined) setError(options.error);
      }
    },
    [cancelPreviewPublish, disposeSubscription, restoreSnapshot, updateSnapshotCount],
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
    setPreviewText("");
    setTimeline([]);
    const requestId = crypto.randomUUID();
    requestIdRef.current = requestId;
    activeServiceRef.current = service;
    // 快照必须在开始增强前抓：此刻编辑器里还是用户原稿，mention 节点也还在。
    const capturedSnapshot = getDraftSnapshotRef.current?.() ?? null;
    const snapshot: PromptEnhanceDraftSnapshot = capturedSnapshot ?? { text: draft };
    originalSnapshotRef.current = { ...snapshot, text: snapshot.text || draft };
    streamTextRef.current = "";
    timelineIdRef.current = 0;
    pushSnapshot(originalSnapshotRef.current);
    streamingRef.current = true;
    setStreaming(true);

    try {
      subscriptionRef.current = service.onDidEnhanceEvent((event: PromptEnhanceStreamEvent) => {
        if (requestIdRef.current !== requestId) return;
        switch (event.type) {
          case "started":
            return;
          case "progress": {
            const entry: PromptEnhanceProgressState = {
              stage: event.stage,
              message: event.message,
              ...(event.hop !== undefined ? { hop: event.hop } : {}),
              ...(event.maxHops !== undefined ? { maxHops: event.maxHops } : {}),
              ...(event.toolName ? { toolName: event.toolName } : {}),
              ...(event.query ? { query: event.query } : {}),
            };
            if (mountedRef.current) {
              setProgress(entry);
              timelineIdRef.current += 1;
              const nextEntry: PromptEnhanceTimelineEntry = { id: timelineIdRef.current, ...entry };
              setTimeline((current) => appendTimelineEntry(current, nextEntry));
            }
            return;
          }
          case "delta": {
            // 只累积 + 节流发布预览；编辑器在流式期间保持逐字不变。
            streamTextRef.current += event.text;
            schedulePreviewPublish();
            return;
          }
          case "done": {
            const finalText = event.text.trim() ? event.text : streamTextRef.current;
            if (!finalText.trim()) {
              failCurrent("prompt_enhance_empty");
              return;
            }
            // 先落状态再写编辑器：这次程序化写入触发的 onChange 不能再被当成"用户接管"。
            requestIdRef.current = null;
            activeServiceRef.current = null;
            streamingRef.current = false;
            disposeSubscription();
            cancelPreviewPublish();
            streamTextRef.current = "";
            inputApiRef.current?.setTextWithPluginMentions(finalText);
            if (mountedRef.current) {
              setStreaming(false);
              setProgress(null);
              setPreviewText("");
              setLastMetadata(event.metadata ?? null);
              setLastComparison({
                original: originalSnapshotRef.current.text,
                enhanced: finalText,
              });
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
    cancelPreviewPublish,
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
    schedulePreviewPublish,
    service,
    textRef,
    workspacePath,
  ]);

  const cancel = useCallback(() => {
    if (!requestIdRef.current) return;
    // 逐字恢复：正文与 mention 节点都从增强前的 editorStateJson 还原。
    abortCurrent({ restore: true, popSnapshot: true, error: null });
  }, [abortCurrent]);

  const restoreLatest = useCallback(() => {
    if (streamingRef.current) return;
    const previous = snapshotsRef.current.pop();
    if (previous === undefined) return;
    updateSnapshotCount();
    restoreSnapshot(previous);
    setError(null);
    setLastComparison(null);
    setLastMetadata(null);
  }, [restoreSnapshot, updateSnapshotCount]);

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
      // 流式期间编辑器不该被本 hook 写过，所以任何变更都是用户真实输入：
      // 停止增强、保留用户内容，并丢掉这次增强的快照（否则"还原原稿"会盖掉用户新写的字）。
      abortCurrent({ restore: false, popSnapshot: true, error: null });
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
      cancelPreviewPublish();
      if (!requestId) return;
      try {
        activeServiceRef.current?.cancel(requestId);
      } catch {
        // 卸载路径只做 best-effort 清理。
      } finally {
        activeServiceRef.current = null;
      }
    },
    [cancelPreviewPublish, disposeSubscription],
  );

  return {
    streaming,
    canEnhance:
      enabled && draftAvailable && Boolean(workspacePath.trim()) && Boolean(service) && !streaming,
    error,
    snapshotCount,
    modePreference,
    progress,
    previewText,
    timeline,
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
