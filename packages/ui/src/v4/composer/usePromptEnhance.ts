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
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useShallow } from "zustand/react/shallow";
import type { IPromptEnhancerService, IServiceAccessor } from "@zcode/services";
import type {
  PromptEnhanceModePreference,
  PromptEnhanceProgressStage,
  PromptEnhanceRequest,
  PromptEnhanceResultMetadata,
  PromptEnhanceStreamEvent,
} from "@zcode/shared";
import type { V4ComposerDraft } from "@/v4/composer/composerDraftStore.js";
import type { LexicalChatInputHandle } from "@/LexicalChatInput.js";
import { resolveWorkspaceServices } from "@/lib/workspaceServiceResolver.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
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
  workspaceIdentity?: string;
  remoteSessionId?: string;
  /** 归属仍按项目工作区解析，文件、Git 和检索使用任务实际 cwd。 */
  worktreeCwd?: string;
  /** Composer 已解析的工作区身份；缺失时不注入全局 Git 摘要。 */
  workspaceKey?: string;
  /** workspace + draft scope 身份；变化时清空快照并取消进行中的增强。 */
  scopeKey: string;
  /** 同一路径、同一正文的新建草稿也会更换代次。 */
  composerDraftScopeToken?: symbol;
  /** 浮层已挂载时局部发布，避免每帧重渲染整个 Composer；独立消费者仍读 previewText。 */
  previewPublisherRef?: RefObject<((text: string) => void) | null>;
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

interface ActiveEnhancement {
  requestId: string;
  service: IPromptEnhancerService;
  input: LexicalChatInputHandle;
  submitted: boolean;
  draft: string;
  snapshot: PromptEnhanceDraftSnapshot;
  subscription: DisposableSubscription | null;
  cancelPreview: (() => void) | null;
  pendingPreview: string;
  preview: string;
  timelineId: number;
}

interface EnhanceRoute {
  service: IPromptEnhancerService;
  services: IServiceAccessor;
  workspacePath: string;
  cwd: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  sourceServerId?: string;
  isRemoteWorkspace: boolean;
}

interface EnhanceTarget {
  scopeKey: string;
  composerDraftScopeToken: symbol | undefined;
  workspacePath: string;
  cwd: string;
  workspaceKey: string | undefined;
  route: EnhanceRoute | null;
  isCurrentHost: () => boolean;
  active: ActiveEnhancement | null;
  writing: boolean;
  snapshots: PromptEnhanceDraftSnapshot[];
}

type EnhanceOutcome =
  | Extract<PromptEnhanceStreamEvent, { type: "done" }>
  | { type: "error"; message: string }
  | { type: "cancel" | "discard" };

type EnhanceView = Pick<
  PromptEnhanceController,
  | "streaming"
  | "error"
  | "snapshotCount"
  | "progress"
  | "previewText"
  | "timeline"
  | "lastMetadata"
  | "lastComparison"
> & { runId?: string };

const EMPTY_VIEW: EnhanceView = {
  streaming: false,
  error: null,
  snapshotCount: 0,
  progress: null,
  previewText: "",
  timeline: [],
  lastMetadata: null,
  lastComparison: null,
};

function formatEnhanceFailure(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim()) {
    return cause.message.trim();
  }
  const text = String(cause ?? "").trim();
  return text || "prompt_enhance_failed";
}

async function readPaneGitSummary(
  git: IServiceAccessor["gitService"],
  workspacePath: string,
): Promise<string | undefined> {
  try {
    // 非活动分屏没有自己的 Git 面板。只在点增强时请求一份快照，不启动监听；
    // 真实 hunk 由同一 Host 的增强服务按文件边界和预算提取，UI 不重复拉 diff。
    const result = await git.refresh({
      workspacePath,
      includeIdentity: false,
      includeBranchComparison: false,
    });
    if (result.summary.workspacePath !== workspacePath) return undefined;
    return buildUncommittedGitSummary(result);
  } catch {
    logger.warn("[prompt-enhance] 读取目标工作区 Git 摘要失败，本次跳过摘要");
    return undefined;
  }
}

/**
 * 只保留预览尾窗，避免长流在每个 delta 上持续增长成 O(n²) 的字符串拼接。
 * 原文仍由服务端 `done.text` 保留为权威结果；这里的字符串只是只读预览投影。
 */
function appendPreviewTail(current: string, delta: string): string {
  if (!delta) return current;
  if (delta.length >= PROMPT_ENHANCE_PREVIEW_MAX_CHARS) {
    return delta.slice(-PROMPT_ENHANCE_PREVIEW_MAX_CHARS);
  }
  const keepFromCurrent = PROMPT_ENHANCE_PREVIEW_MAX_CHARS - delta.length;
  const prefix = current.length > keepFromCurrent ? current.slice(-keepFromCurrent) : current;
  return `${prefix}${delta}`;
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
  /** 仅由 E2E 夹具提供，缺省沿用无 metadata 的旧端终态。 */
  metadata?: PromptEnhanceResultMetadata;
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
  const block = `${lines.join("\n")}\n`;
  return block.repeat(Math.ceil(totalChars / block.length)).slice(0, totalChars);
}

/**
 * 构建合成增强器（仅在 E2E 门禁打开时安装）。
 *
 * 为什么装在服务访问器上而不是绕过 hook：这样 start/delta/done/cancel、
 * 快照、预览节流、单次 commit 全部走生产路径，测的才是真实状态机。
 */
function createSyntheticPromptEnhancerService(plan: PromptEnhanceSyntheticPlan) {
  const listeners = new Map<(event: PromptEnhanceStreamEvent) => void, symbol>();
  // 多个 Composer 共用该服务，单个 timer 会让取消 A 时误停最后启动的 B。
  const active = new Map<string, AbortController>();
  const emit = (event: PromptEnhanceStreamEvent): void => {
    // 和真实增强器一样冻结本帧接收者；分发中换订阅只能从下一帧起生效。
    for (const [listener, subscription] of [...listeners]) {
      if (listeners.get(listener) === subscription) listener(event);
    }
  };
  return {
    onDidEnhanceEvent(listener: (event: PromptEnhanceStreamEvent) => void) {
      const subscription = Symbol();
      listeners.set(listener, subscription);
      return {
        dispose: () => {
          if (listeners.get(listener) === subscription) listeners.delete(listener);
        },
      };
    },
    async enhance(request: PromptEnhanceRequest): Promise<void> {
      const requestId = request.requestId;
      const finalText = buildSyntheticEnhanceText(plan.totalChars);
      // 固定向上取整的块长会把 20k / 3000 实际缩成 2858 个事件；按累计边界切分才不漏拍。
      const deltaCount = Math.max(1, Math.min(finalText.length, Math.floor(plan.deltaCount)));
      const deltasPerTick = Math.max(1, plan.deltasPerTick ?? Math.ceil(deltaCount / 300));
      const tickIntervalMs = plan.tickIntervalMs ?? 4;
      if (active.has(requestId)) {
        emit({ requestId, type: "error", message: "prompt_enhance_duplicate_request" });
        return;
      }
      const controller = new AbortController();
      active.set(requestId, controller);
      emit({ requestId, type: "started" });
      if (controller.signal.aborted) return;
      emit({
        requestId,
        type: "progress",
        stage: "collecting_context",
        message: "Synthetic E2E stream: collecting anchors",
      });
      if (controller.signal.aborted) return;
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
      if (controller.signal.aborted) return;
      let cursor = 0;
      await new Promise<void>((resolve) => {
        const pump = (): void => {
          if (controller.signal.aborted) return;
          const end = Math.min(deltaCount, cursor + deltasPerTick);
          while (cursor < end) {
            const from = Math.floor((cursor * finalText.length) / deltaCount);
            cursor += 1;
            const to = Math.floor((cursor * finalText.length) / deltaCount);
            emit({ requestId, type: "delta", text: finalText.slice(from, to) });
            if (controller.signal.aborted) return;
          }
          if (cursor < deltaCount) {
            timer = setTimeout(pump, tickIntervalMs);
            return;
          }
          active.delete(requestId);
          emit({ requestId, type: "done", text: finalText, ...(plan.metadata ? { metadata: plan.metadata } : {}) });
          resolve();
        };
        let timer = setTimeout(pump, tickIntervalMs);
        controller.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    },
    cancel(requestId: string): void {
      const controller = active.get(requestId);
      if (!controller) return;
      active.delete(requestId);
      controller.abort();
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

async function cancelEnhancement(service: IPromptEnhancerService, requestId: string): Promise<void> {
  try {
    // 本地 cancel 同步返回，RPC 代理实际返回 Promise；迟到的取消失败只记日志。
    await service.cancel(requestId);
  } catch (cause) {
    logger.warn("[prompt-enhance] 取消增强失败", { error: formatEnhanceFailure(cause) });
  }
}

function releaseEnhancement(request: ActiveEnhancement, cancel: boolean): void {
  request.cancelPreview?.();
  try {
    request.subscription?.dispose();
  } catch (cause) {
    logger.warn("[prompt-enhance] 释放增强订阅失败", { error: formatEnhanceFailure(cause) });
  }
  // 等待 Git 摘要时只有本地 owner，还没把 requestId 交给 Host。
  if (cancel && request.submitted) void cancelEnhancement(request.service, request.requestId);
}

function ownsEnhanceDraft(target: EnhanceTarget, params: UsePromptEnhanceParams, request: ActiveEnhancement): boolean {
  // 同名草稿、同一编辑器甚至相同正文也可能已经换代；只在提交/回写边界读取编辑器。
  return params.enabled && params.scopeKey === target.scopeKey && params.workspaceKey === target.workspaceKey &&
    params.composerDraftScopeToken === target.composerDraftScopeToken && params.inputApiRef.current === request.input &&
    target.isCurrentHost() && request.input.getMarkdown() === request.draft;
}

function restoreSnapshot(params: UsePromptEnhanceParams, snapshot: PromptEnhanceDraftSnapshot): void {
  // Composer 按 editorStateJson → mention → text 恢复，不能再补写一次纯文本破坏节点。
  if (params.restoreDraftSnapshot) params.restoreDraftSnapshot(snapshot);
  else params.inputApiRef.current?.setText(snapshot.text);
}

export function usePromptEnhance(params: UsePromptEnhanceParams): PromptEnhanceController {
  const {
    enabled,
    draftAvailable,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    worktreeCwd,
    scopeKey,
    composerDraftScopeToken,
  } = params;
  const cwd = worktreeCwd || workspacePath;
  const services = useOptionalServices();
  const resolveRoute = useCallback(
    (registry: ReturnType<typeof useRemoteWorkspaceSessionStore.getState>): EnhanceRoute | null => {
      const base = registry.baseServices ?? services;
      if (!base) return null;
      // 增强不应依赖索引开关或索引路由；统一 workspace resolver 只按 attachment
      // 的项目归属选 Host，并把 worktreeCwd 单独保留为本轮文件/Git 操作目录。
      const resolved = resolveWorkspaceServices(
        { workspacePath, worktreeCwd, workspaceIdentity, remoteSessionId },
        base,
        registry,
      );
      if (!resolved) return null;
      const enhancer = resolved.services.promptEnhancerService;
      if (!enhancer) return null;
      return {
        service: enhancer,
        services: resolved.services,
        workspacePath: resolved.workspacePath,
        cwd: resolved.cwd,
        workspaceIdentity: resolved.workspaceIdentity,
        remoteSessionId: resolved.remoteSessionId,
        sourceServerId: resolved.sourceServerId,
        isRemoteWorkspace: resolved.isRemoteWorkspace,
      };
    },
    [services, workspacePath, worktreeCwd, workspaceIdentity, remoteSessionId],
  );
  const route = useRemoteWorkspaceSessionStore(useShallow(resolveRoute));
  const service = route?.service;
  const repository = useContext(GitStatusRepositoryContext);
  // Git pane 没有连接代凭据。远端即使身份和目录相同，重连后也必须向本次 resolver 选出的 Host 单独取证。
  const gitKey = route?.workspaceIdentity || (worktreeCwd ? cwd : workspaceKey);
  const gitState =
    !route?.isRemoteWorkspace &&
    workspaceKey?.trim() &&
    repository &&
    repository.state.workspaceKey === gitKey &&
    repository.workspacePath === cwd &&
    repository.state.summary.workspacePath === cwd &&
    !repository.state.loading &&
    !repository.state.error
      ? repository.state
      : undefined;
  const [view, setView] = useState(EMPTY_VIEW);
  const [modePreference, setModePreference] = useState<PromptEnhanceModePreference>("auto");
  const targetRef = useRef<EnhanceTarget | null>(null);
  const latestRef = useRef({ params, gitState, modePreference });

  useLayoutEffect(() => {
    // 重开草稿可复用同一 scopeKey、编辑器和正文，只有草稿 owner 的 token 能区分这两代。
    // 提交时先撤权，再退订并取消原 Host 请求，不能等普通 effect 让旧 done 写入新草稿。
    const target: EnhanceTarget = {
      scopeKey,
      composerDraftScopeToken,
      workspacePath: route?.workspacePath ?? workspacePath,
      cwd: route?.cwd ?? cwd,
      workspaceKey,
      route,
      isCurrentHost: () => {
        const current = resolveRoute(useRemoteWorkspaceSessionStore.getState());
        return route !== null && current !== null && current.service === route.service &&
          current.services === route.services && current.workspacePath === route.workspacePath &&
          current.cwd === route.cwd && current.workspaceIdentity === route.workspaceIdentity &&
          current.remoteSessionId === route.remoteSessionId &&
          current.sourceServerId === route.sourceServerId &&
          current.isRemoteWorkspace === route.isRemoteWorkspace;
      },
      active: null,
      writing: false,
      snapshots: [],
    };
    targetRef.current = target;
    setView(EMPTY_VIEW);
    return () => {
      targetRef.current = null;
      if (target.active) releaseEnhancement(target.active, true);
    };
  }, [scopeKey, composerDraftScopeToken, workspacePath, cwd, workspaceKey, route, resolveRoute]);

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

  const schedulePreviewPublish = useCallback((request: ActiveEnhancement) => {
    if (request.cancelPreview) return;
    const publish = () => {
      // 帧可能已经出队，cancelAnimationFrame 无法拦回。旧帧不能发布，也不能清掉新帧的句柄。
      if (targetRef.current?.active !== request) return;
      request.cancelPreview = null;
      // 一帧只把本帧增量与旧尾窗合并一次。直接通知只读浮层，避免全部附件和 Lexical 跟着重渲染。
      const previewText = appendPreviewTail(request.preview, request.pendingPreview);
      request.pendingPreview = "";
      if (request.preview === previewText) return;
      request.preview = previewText;
      const publishText = latestRef.current.params.previewPublisherRef?.current;
      if (publishText) publishText(previewText);
      else setView((current) => current.runId === request.requestId ? { ...current, previewText } : current);
    };
    if (typeof requestAnimationFrame === "function") {
      const frame = requestAnimationFrame(publish);
      request.cancelPreview = () => {
        if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
      };
    } else {
      const timer = setTimeout(publish, PROMPT_ENHANCE_PREVIEW_FLUSH_MS);
      request.cancelPreview = () => clearTimeout(timer);
    }
  }, []);

  const finish = useCallback((request: ActiveEnhancement, outcome: EnhanceOutcome) => {
    const target = targetRef.current;
    // 共享事件和 enhance() 的 reject 都可能迟到。只有原请求能认领终态，且只能认领一次。
    if (target?.active !== request) return;
    target.active = null;
    target.writing = true;
    const { params: current } = latestRef.current;
    const { input, snapshot } = request;
    let update: Partial<EnhanceView> = { timeline: [] };
    try {
      // IME 候选可能已改变 Lexical 正文但还没发 onChange。只在写入边界核实原稿，
      // 不逐 delta 读编辑器，也不把程序化回填触发的 onChange 当作新请求的用户输入。
      if (outcome.type === "discard" || !ownsEnhanceDraft(target, current, request)) return;
      if (outcome.type === "done" && outcome.text.trim()) {
        try {
          input.setTextWithPluginMentions(outcome.text);
        } catch (cause) {
          // 写入中途失败也按原目标恢复，不能重试终稿或给已切换的编辑器补写原稿。
          update.error = formatEnhanceFailure(cause);
          if (targetRef.current === target && current.inputApiRef.current === input) {
            restoreSnapshot(current, snapshot);
          }
          return;
        }
        // 成功写入后才占用撤销栈；满栈时取消或失败不能挤掉最早一份成功快照。
        target.snapshots.push(snapshot);
        if (target.snapshots.length > PROMPT_ENHANCE_SNAPSHOT_LIMIT) target.snapshots.shift();
        update = {
          snapshotCount: target.snapshots.length,
          lastMetadata: outcome.metadata ?? null,
          lastComparison: { original: snapshot.text, enhanced: outcome.text },
        };
      } else {
        // 中间 delta 尚未经过引用守卫，空终稿也不能退回预览正文提交。
        if (outcome.type === "done") update.error = "prompt_enhance_empty";
        if (outcome.type === "error") update.error = outcome.message || "prompt_enhance_failed";
        // 显式停止先撤销写入权和订阅，收不到服务随后发出的 cancelled；本地结算同一结果。
        if (outcome.type === "cancel") update.error = "cancelled";
        restoreSnapshot(current, snapshot);
      }
    } catch (cause) {
      update.error = formatEnhanceFailure(cause);
    } finally {
      target.writing = false;
      if (targetRef.current === target) {
        setView((previous) => previous.runId !== request.requestId ? previous : ({
          ...previous,
          runId: undefined,
          streaming: false,
          progress: null,
          previewText: "",
          error: null,
          ...update,
        }));
      }
      // error/reject 已是服务端终态，不能再把 cancel 当通用清理动作；某些 Host 的
      // cancel 会按共享通道处理，迟到错误若误取消可能伤及同一 Host 的下一请求。
      // 只有用户接管、显式取消或目标卸载才发送请求级 cancel。
      releaseEnhancement(request, outcome.type === "cancel" || outcome.type === "discard");
    }
  }, []);

  useLayoutEffect(() => {
    // 只发布已提交的回调，避免并发渲染把下一目标的恢复函数提前暴露给旧请求。
    // Composer 每帧传入新闭包，这里更新读取入口，不重绑订阅或快捷键。
    latestRef.current = { params, gitState, modePreference };
    const active = targetRef.current?.active;
    if (active && (!params.enabled || params.inputApiRef.current !== active.input)) {
      finish(active, { type: "discard" });
    }
  });

  const start = useCallback(() => {
    const target = targetRef.current;
    const { params: current, gitState: state, modePreference: mode } = latestRef.current;
    if (!target || target.active || target.writing || !current.enabled || !current.draftAvailable) {
      return;
    }
    const { workspacePath: projectPath, cwd: path, route: approved } = target;
    if (!projectPath.trim() || !path.trim()) return;
    if (!approved || !target.isCurrentHost()) {
      setView((previous) => ({ ...previous, error: "prompt_enhance_service_unavailable" }));
      return;
    }

    const { service: enhancer } = approved;
    const input = current.inputApiRef.current;
    if (!input) return;
    let draft: string;
    let snapshot: PromptEnhanceDraftSnapshot;
    try {
      // Composer 一次读取同一份 Lexical 的正文与节点。显式返回 null 表示编辑器还未接管新 scope。
      const captured = current.getDraftSnapshot?.();
      if (captured === null) return;
      draft = captured?.text ?? input.getMarkdown();
      if (!draft.trim()) return;
      snapshot = captured ?? { text: draft };
    } catch (cause) {
      if (targetRef.current !== target || target.active) return;
      const error = formatEnhanceFailure(cause);
      setView((previous) => ({ ...previous, error }));
      return;
    }
    if (targetRef.current !== target || target.active) return;
    const requestId = crypto.randomUUID();
    const request: ActiveEnhancement = {
      requestId,
      service: enhancer,
      input,
      submitted: false,
      draft,
      snapshot,
      subscription: null,
      cancelPreview: null,
      pendingPreview: "",
      preview: "",
      timelineId: 0,
    };
    target.active = request;
    // 取消和重启可能在同一批 React 更新里完成，预览浮层未必会经历卸载。
    current.previewPublisherRef?.current?.("");
    setView((previous) => ({
      ...previous,
      runId: requestId,
      streaming: true,
      lastMetadata: null,
      lastComparison: null,
      error: null,
      progress: null,
      previewText: "",
      timeline: [],
    }));

    const run = async () => {
      // Git 刷新期间草稿、模型和现场对象都可能被下一轮复用，先固定本次提交的数据。
      const { enhancerModel, locale } = current;
      const model = enhancerModel ? { providerId: enhancerModel.providerId, modelId: enhancerModel.modelId } : null;
      const liveContext = structuredClone(current.getLiveContext?.(draft));
      if (targetRef.current?.active !== request) return;
      if (!target.isCurrentHost()) {
        finish(request, { type: "discard" });
        return;
      }
      const boundGit = approved.services.gitService;
      const borrowedGit = approved.isRemoteWorkspace &&
        boundGit === useRemoteWorkspaceSessionStore.getState().baseServices?.gitService;
      let gitSummary = buildUncommittedGitSummary(state);
      if (!state && boundGit && !borrowedGit) {
        gitSummary = await readPaneGitSummary(boundGit, path);
        // 等待期间可取消、换 Host 或在原地重开同名草稿。旧 Git 结果不能启动第二次增强。
        if (targetRef.current?.active !== request) return;
      }
      if (!ownsEnhanceDraft(target, latestRef.current.params, request)) {
        finish(request, { type: "discard" });
        return;
      }
      const subscription = enhancer.onDidEnhanceEvent((event: PromptEnhanceStreamEvent) => {
        // 订阅阶段可能同步冲刷旧帧；只有真正提交后，原请求才有权接收同 ID 的事件。
        if (!request.submitted || targetRef.current?.active !== request || event.requestId !== requestId) return;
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
            const nextEntry = { id: ++request.timelineId, ...entry };
            setView((previous) => previous.runId !== requestId ? previous : ({
              ...previous,
              progress: entry,
              timeline: appendTimelineEntry(previous.timeline, nextEntry),
            }));
            return;
          }
          case "delta":
            // 只累积 + 节流发布预览；编辑器在流式期间保持逐字不变。
            // 预览只保留尾窗，不能让 20k/3000 delta 在内存里反复拼整段长字符串。
            if (!event.text) return;
            request.pendingPreview = appendPreviewTail(request.pendingPreview, event.text);
            schedulePreviewPublish(request);
            return;
          case "done":
          case "error":
            finish(request, event);
            return;
        }
      });
      // RPC 订阅可能同步冲刷缓冲事件；若已经终结，不能遗留订阅或再次发起请求。
      if (targetRef.current?.active !== request) {
        subscription.dispose();
        return;
      }
      request.subscription = subscription;
      if (!target.isCurrentHost()) {
        finish(request, { type: "discard" });
        return;
      }
      request.submitted = true;
      await enhancer.enhance({
        requestId,
        workspacePath: path,
        // 项目归属取已批准的连接快照；实际 worktree cwd 单独传给文件/Git 现场，不能被 identity 反解覆盖。
        ...(approved.isRemoteWorkspace ? {
          workspaceIdentity: approved.workspaceIdentity,
          remoteSessionId: approved.remoteSessionId,
        } : {}),
        draft,
        mode,
        enhancerModel: model,
        ...(locale ? { locale } : {}),
        ...(liveContext?.focusFiles ? { focusFiles: liveContext.focusFiles } : {}),
        ...(liveContext?.selection ? { selection: liveContext.selection } : {}),
        ...(liveContext?.recentMessages ? { recentMessages: liveContext.recentMessages } : {}),
        ...(gitSummary ? { gitSummary } : {}),
      });
    };
    void run().catch((cause: unknown) => {
      // 共享流可能先送达 done，RPC 随后才 reject；这里不能读取或结算下一轮请求。
      if (targetRef.current?.active !== request) return;
      finish(request, { type: "error", message: formatEnhanceFailure(cause) });
    });
  }, [finish, schedulePreviewPublish]);

  const cancel = useCallback(() => {
    const active = targetRef.current?.active;
    if (active) finish(active, { type: "cancel" });
  }, [finish]);

  const restoreLatest = useCallback(() => {
    const target = targetRef.current;
    const { params: current } = latestRef.current;
    if (!target || target.active || target.writing || !current.enabled) return;
    if (!current.inputApiRef.current || !target.isCurrentHost()) return;
    const snapshot = target.snapshots.at(-1);
    if (!snapshot) return;
    // 恢复也可能同步触发编辑器回调；成功后再出栈，失败时保留可重试的原稿。
    target.writing = true;
    try {
      restoreSnapshot(current, snapshot);
      if (targetRef.current !== target) return;
      target.snapshots.pop();
      const snapshotCount = target.snapshots.length;
      setView((previous) => ({
        ...previous,
        snapshotCount,
        error: null,
        lastComparison: null,
        lastMetadata: null,
      }));
    } catch (cause) {
      if (targetRef.current !== target) return;
      const error = formatEnhanceFailure(cause);
      setView((previous) => ({ ...previous, error }));
    } finally {
      target.writing = false;
    }
  }, []);

  const dismissComparison = useCallback(() => {
    setView((previous) => ({ ...previous, lastComparison: null, lastMetadata: null }));
  }, []);

  const dismissError = useCallback(() => {
    setView((previous) => ({ ...previous, error: null }));
  }, []);

  const clearSnapshots = useCallback(() => {
    const target = targetRef.current;
    if (!target || target.writing) return;
    target.snapshots.length = 0;
    setView((previous) =>
      previous.snapshotCount || previous.error
        ? { ...previous, snapshotCount: 0, error: null, lastComparison: null, lastMetadata: null }
        : previous,
    );
    // 用户清空事件可以先于 onChange 到达，此时也必须立即撤销本次写入权。
    if (target.active) finish(target.active, { type: "discard" });
  }, [finish]);

  const handleEditorTextChange = useCallback(
    (value: string) => {
      if (value.length === 0) {
        clearSnapshots();
        return;
      }
      // 流式时任何 onChange 都是用户接管，不恢复原稿覆盖新输入。
      const active = targetRef.current?.active;
      if (active) finish(active, { type: "discard" });
    },
    [clearSnapshots, finish],
  );

  return {
    ...view,
    canEnhance:
      enabled && draftAvailable && Boolean(workspacePath.trim()) && Boolean(service) && !view.streaming,
    modePreference,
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
