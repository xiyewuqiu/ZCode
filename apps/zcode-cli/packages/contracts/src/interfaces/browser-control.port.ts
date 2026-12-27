import type { TraceContext } from "../tracing/tracer.js";
import type {
  BrowserBackendDescriptor,
  BrowserCommand,
  BrowserCommandResult,
} from "@zcode/shared";

/**
 * BrowserControlPort —— agent 侧浏览器控制端口。
 *
 * browser-client 库把 agent.browsers.* 的每个调用构造成 BrowserCommand，经此端口执行；
 * 实现（ProtocolBrowserControlBroker）把它翻译成 ZCode Protocol 的
 * interaction/browserExecute 反向请求，由 app（host→main WebContentsView/CDP）执行。
 *
 * Browser 的类型和 runtime schema 必须从 @zcode/shared 复用：shared 是 browser-use wire
 * 契约的唯一事实源，contracts 只保留 CLI 进程独有的控制端口输入与生命周期方法。
 */
export {
  BROWSER_DEFAULT_BROWSER_NAME_METADATA_KEY,
  BROWSER_USE_DEFAULT_BROWSER_NAMES,
  BROWSER_USE_EXTENSIONS_PAGE_URLS,
  BROWSER_VIEWPORT_LIMITS,
  BROWSER_VIEWPORT_PRESETS,
  BROWSER_VIEWPORT_ZOOM_OPTIONS,
  DEFAULT_AGENT_BROWSER_VIEWPORT,
  DEFAULT_BROWSER_USE_DEFAULT_BROWSER,
  DEFAULT_BROWSER_VIEWPORT_ZOOM,
  DEFAULT_EMBEDDED_BROWSER_VIEWPORT_PREFERENCE,
  browserBackendDescriptorSchema,
  browserBackendListResultSchema,
  browserBackendTypeSchema,
  browserCapabilityDescriptorSchema,
  browserClientModeSchema,
  browserCommandContextSchema,
  browserCommandMethodSchema,
  browserCommandResultSchema,
  browserCommandSchema,
  browserDialogSchema,
  browserDiscoveryContextSchema,
  browserElementRectSchema,
  browserErrorCodeSchema,
  browserKeyModifierSchema,
  browserMouseButtonSchema,
  browserPageStateSchema,
  browserPlaywrightActionSchema,
  browserPlaywrightLocatorOperationSchema,
  browserPlaywrightModifierSchema,
  browserPointSchema,
  browserRecordingActionSchema,
  browserRecordingArtifactSchema,
  browserRecordingJobSchema,
  browserRecordingOptionsSchema,
  browserResponseMetaSchema,
  browserSessionContextKindSchema,
  browserSessionContextSchema,
  browserUseDefaultBrowserSchema,
  browserSnapshotDomNodeSchema,
  browserSnapshotElementSchema,
  browserSnapshotSchema,
  browserTabSummarySchema,
  browserUserTabInfoSchema,
  browserViewportInputSchema,
  browserViewportSizeSchema,
  browserViewportZoomSchema,
  embeddedBrowserViewportPreferenceSchema,
} from "@zcode/shared";

export type {
  BrowserBackendDescriptor,
  BrowserBackendListResult,
  BrowserBackendType,
  BrowserCapabilityDescriptor,
  BrowserClientMode,
  BrowserCommand,
  BrowserCommandContext,
  BrowserCommandMethod,
  BrowserCommandResult,
  // 修复原因（2026-12-27）：原入口只转发了弹窗 schema，facade 还需复用 shared 的弹窗类型。
  BrowserDialog,
  BrowserDiscoveryContext,
  BrowserElementRect,
  BrowserErrorCode,
  BrowserKeyModifier,
  BrowserMouseButton,
  BrowserPageState,
  BrowserPlaywrightAction,
  BrowserPlaywrightLocatorOperation,
  BrowserPlaywrightModifier,
  BrowserPoint,
  BrowserRecordingAction,
  BrowserRecordingArtifact,
  BrowserRecordingJob,
  BrowserRecordingOptions,
  BrowserResponseMeta,
  BrowserSessionContext,
  BrowserSessionContextKind,
  BrowserSnapshot,
  BrowserSnapshotDomNode,
  BrowserSnapshotElement,
  BrowserTabSummary,
  BrowserUserTabInfo,
  BrowserUseDefaultBrowser,
  BrowserUseExtensionBrowser,
  BrowserViewportPresetId,
  BrowserViewportSize,
  BrowserViewportZoom,
  EmbeddedBrowserViewportPreference,
} from "@zcode/shared";

/** 扩展 backend 在 descriptor metadata 里上报的浏览器名键（如 "Google Chrome"、"Microsoft Edge"）。 */
export const BROWSER_NAME_METADATA_KEY = "browserName";

export interface BrowserControlExecuteInput {
  /** 精确 runtime backend id；不能只传 iab/extension/cdp family。 */
  browserId: string;
  /** backend connection generation；旧代请求必须 fail closed。 */
  browserGeneration: number;
  sessionId: string;
  turnId?: string;
  command: BrowserCommand;
  traceContext?: TraceContext;
  signal?: AbortSignal;
}

export interface BrowserControlListInput {
  sessionId: string;
  turnId?: string;
  traceContext?: TraceContext;
  signal?: AbortSignal;
}

/** 子会话 Browser 请求的 tab 归属：子会话自己（dwf 子代理）或父会话（core Agent 子代理）。 */
export type BrowserChildSessionTabOwner = "child" | "parent";

export interface BrowserControlPort {
  /** 只返回完成握手且当前 context 可达的 backend，不允许伪造 stub。 */
  list(input: BrowserControlListInput): Promise<BrowserBackendDescriptor[]>;
  execute(input: BrowserControlExecuteInput): Promise<BrowserCommandResult>;
  /** turn 结束时取消该 turn 尚未完成的 IAB 请求，不跨 session 清 tab。 */
  turnEnded?(input: BrowserControlListInput): Promise<void>;
  /** session 关闭时释放 browser guest、pending request 与 lease。 */
  closeSession?(input: BrowserControlListInput): Promise<void>;
  /**
   * 为一个客户端不认识的子会话派生端口：workspace / clientMode 按 parentSessionId 的会话解析。
   *
   * - `tabOwner: "child"`（默认，dwf 子代理）：tab 归属是子会话自己的 sessionId；派生端口的
   *   closeSession 连 tab 一起关，并结束这份登记。
   * - `tabOwner: "parent"`（core Agent 子代理）：下发的 sessionId 换成父会话，子代理与当前对话共用同一组
   *   tab（桌面据此展开面板、tabs.list 列出对话全部 tab）；派生端口的 turnEnded / closeSession 不向
   *   桌面发生命周期，tab 交给父会话自己的生命周期管理，closeSession 只结束登记。
   *
   * 登记结束后该子会话的请求与从未登记的一样被拒。
   *
   * 缺席表示实现不按客户端会话校验 sessionId（如 CLI headless CDP），子会话直接用本端口。
   * 见 apps/zcode-cli/packages/dynamic-workflow/docs/execution-engine.md「Subagent sessions」。
   */
  forChildSession?(input: {
    childSessionId: string;
    parentSessionId: string;
    tabOwner?: BrowserChildSessionTabOwner;
  }): BrowserControlPort;
}
