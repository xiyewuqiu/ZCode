import { relative, resolve } from "node:path";
import {
  PROMPT_ENHANCE_UNCOMMITTED_DIFF_MAX_CHARS,
  clampEnhanceText,
  classifyPromptEnhanceIndexStatus,
  createPromptEnhanceRunner,
  enhanceWorkspaceFile,
  isEnhanceWorkspacePath,
  type PromptEnhanceSlice,
} from "@zcode/context-engine";
import { completeNewModelSelection, validateModelSelectionOptions } from "@zcode/provider";
import {
  parseRemoteWorkspaceIdentity, remoteHostIdFromWorkspaceIdentity,
  REMOTE_WORKSPACE_BIND_SESSION_MISSING_ERROR_CODE, WORKSPACE_SESSION_GENERATION_CHANGED_ERROR_CODE,
} from "@zcode/shared";
import type {
  ContextStatusSnapshot, GitFileChange, ModelSelection, PromptEnhanceExternalEvidenceProvider,
  PromptEnhanceIndexStatus, PromptEnhanceRequest,
  ZCodeWorkspaceModelMessage, ZCodeWorkspaceModelTool, ZCodeWorkspaceModelToolCall,
} from "@zcode/shared";
import type { ContextService, IContextService } from "#src/context/index.js";
import type { IFileService } from "#src/file/file.js";
import type { IGitService } from "#src/git/git.js";
import type { IModelSelectionService, ModelSelectionView } from "#src/model-provider/providerFacadeServices.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { IPromptEnhancerService } from "./promptEnhancer.js";

const log = createServiceLogger("prompt-enhancer");
const SLICE_MAX_CHARS = 8_000;
const SLICE_PAGE_BYTES = 128 * 1024;
const SLICE_SCAN_BYTES = 4 * 1024 * 1024;
const DIFF_FILE_LIMIT = 3;
const NO_MODEL_MESSAGE =
  "No model is available for prompt enhancement. Select a model in chat settings first.";

export type PromptEnhancerModelMessage = ZCodeWorkspaceModelMessage;
export type PromptEnhancerModelTool = ZCodeWorkspaceModelTool;
export type PromptEnhancerModelToolCall = ZCodeWorkspaceModelToolCall;

export interface PromptEnhancerModelResult {
  text: string;
  toolCalls?: PromptEnhancerModelToolCall[];
  finishReason?: string;
}

export interface PromptEnhancerTextGenerator {
  generateText(input: {
    requestId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
    selection: ModelSelection;
    messages: readonly PromptEnhancerModelMessage[];
    tools?: readonly PromptEnhancerModelTool[];
    stream?: boolean;
    onDelta?: (text: string) => void;
    signal: AbortSignal;
  }): Promise<string | PromptEnhancerModelResult>;
}

export interface CreatePromptEnhancerServiceOptions {
  contextService: Pick<IContextService, "query" | "queryLineage"> &
    Partial<Pick<ContextService, "listIndexStatuses" | "getStatus" | "getRepoSymbolMap" | "traceReferences" | "readIndexEnablementId">>;
  modelSelection: Pick<IModelSelectionService, "getView">;
  textGenerator: PromptEnhancerTextGenerator;
  fileService?: Pick<IFileService, "readTextFile"> & Partial<Pick<IFileService, "resolvePath">>;
  gitService?: Pick<IGitService, "getChanges" | "getDiff">;
  externalEvidenceProvider?: PromptEnhanceExternalEvidenceProvider;
  externalEvidenceTimeoutMs?: number;
}

export interface PromptEnhancerService extends IPromptEnhancerService {
  /** 取消所有在途请求并释放事件监听；由 Host 的 dispose 生命周期调用。 */
  dispose(): void;
}

function resolveSelection(request: PromptEnhanceRequest, view: ModelSelectionView): ModelSelection | null {
  const explicit = request.enhancerModel;
  if (explicit) {
    // 只有未指定专用模型时才跟随默认选择；失效配置不能把草稿和源码悄悄发给另一家提供商。
    const providerId = explicit.providerId.trim();
    const modelId = explicit.modelId.trim();
    return providerId && modelId ? completeNewModelSelection(view, { providerId, modelId }) ?? null : null;
  }
  const selection = view.preferredSelection;
  if (!selection) return null;
  const provider = view.providers.find((item) => item.providerId === selection.providerId);
  const model = provider?.models.find((item) => item.modelId === selection.modelId);
  if (!model) return null;
  const validation = validateModelSelectionOptions(model, selection);
  if (validation.ok) return selection;
  return validation.code === "reasoning-level-missing" ? completeNewModelSelection(view, selection) ?? null : null;
}

// 只允许本服务定义的提示进入共享事件，底层异常可能含模型请求正文、绝对路径或凭据。
class EnhanceFailure extends Error {}
const SERVICE_UNAVAILABLE = "prompt_enhance_service_unavailable";
function isDisconnected(error: unknown): boolean {
  const cause = error as { code?: unknown; message?: unknown } | null;
  const message = typeof error === "string" ? error : cause?.message;
  return cause?.code === "ZCODE_REMOTE_WORKSPACE_DISCONNECTED" || message === "ZCODE_REMOTE_WORKSPACE_DISCONNECTED" ||
    cause?.code === REMOTE_WORKSPACE_BIND_SESSION_MISSING_ERROR_CODE || message === REMOTE_WORKSPACE_BIND_SESSION_MISSING_ERROR_CODE ||
    cause?.code === WORKSPACE_SESSION_GENERATION_CHANGED_ERROR_CODE || message === WORKSPACE_SESSION_GENERATION_CHANGED_ERROR_CODE ||
    message === "ChannelClient is disposed" || message === "ChannelClient disposed" || message === "context service is disposed";
}

function modelFailure(error: unknown): never {
  throw new EnhanceFailure(isDisconnected(error) ? SERVICE_UNAVAILABLE
    : "Prompt enhancement could not use the selected model. Check the model settings and connection.");
}

function indexFailure(error: unknown): "index_disabled" | "unavailable" {
  if (isDisconnected(error)) throw error;
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  return code === "index_disabled" ||
    (error instanceof Error && /^(?:workspace index is disabled\b|index_disabled\b)/iu.test(error.message))
    ? "index_disabled" : "unavailable";
}

function createStatusReader(service: CreatePromptEnhancerServiceOptions["contextService"], request: PromptEnhanceRequest) {
  const { workspacePath } = request;
  const project = request.workspaceIdentity?.trim();
  const expectedHost = project && remoteHostIdFromWorkspaceIdentity(project);
  // 同路径关开后仍能读到 ready 快照，且最后完成时间可能没变。绑定的是开关代，不是时间或构建代。
  const readEnablement = service.readIndexEnablementId?.bind(service, workspacePath);
  const initialEnablement = readEnablement?.();
  let connection = request.remoteSessionId?.trim();
  let owner: string | undefined;
  const matches = (path: string) => path && isEnhanceWorkspacePath(path) && !relative(workspacePath, path);
  return async (): Promise<PromptEnhanceIndexStatus | undefined> => {
    if (!service.listIndexStatuses) return "unavailable"; // 旧 getStatus 可能建库。
    let snapshots: ContextStatusSnapshot[];
    try {
      snapshots = await service.listIndexStatuses([workspacePath], { startIndexing: false });
    } catch (error) {
      return indexFailure(error);
    }
    const snapshot = snapshots?.[0];
    if (!snapshot) return "unavailable";
    const identity = snapshot.workspaceIdentity?.trim() ?? "";
    const remote = identity && parseRemoteWorkspaceIdentity(identity);
    const identityHost = remote ? remoteHostIdFromWorkspaceIdentity(identity) : identity ? "local" : undefined;
    const host = snapshot.hostKey?.trim() || identityHost || undefined;
    const session = snapshot.remoteSessionId?.trim();
    // workspaceIdentity 归属项目，workspacePath/worktreeKey 才是实际目录。旧端缺字段仍限于已绑定的服务；
    // 不能仅凭相同的路径接受另一台机器或另一连接代的热快照，或给远端请求换回本机索引。
    if (snapshots.length !== 1 || !matches(snapshot.workspacePath) ||
        (snapshot.worktreeKey && !matches(snapshot.worktreeKey)) ||
        (identity && identity !== project && !matches(remote ? remote.workspacePath : identity)) ||
        (identityHost && identityHost !== host) || (owner && host && owner !== host) ||
        (expectedHost && host && host !== expectedHost) || (connection && session && session !== connection)) {
      throw new EnhanceFailure("prompt_enhance_workspace_mismatch");
    }
    owner ??= host;
    connection ||= session;
    if (readEnablement) {
      // 异步读摘要或统计期间也可能被撤权。只复核原代，绝不向新代重试同一草稿。
      const current = readEnablement();
      if (!current || !initialEnablement) return "index_disabled";
      if (current !== initialEnablement) return "unavailable";
    }
    return classifyPromptEnhanceIndexStatus(snapshot);
  };
}

async function resolveWorkspaceFile(
  files: CreatePromptEnhancerServiceOptions["fileService"], workspacePath: string, file: string,
) {
  // 字符串包含关系拦不住外指联接；直读与自动 Git 取证都须由当前 Host 核实真实根和目标。
  const rel = enhanceWorkspaceFile(workspacePath, file);
  if (!files?.resolvePath || !rel) return null;
  const [root, path] = await Promise.all([
    files.resolvePath({ path: workspacePath }), files.resolvePath({ path: resolve(workspacePath, rel) }),
  ]);
  return isEnhanceWorkspacePath(root) && isEnhanceWorkspacePath(path) && enhanceWorkspaceFile(root, path) ? path : null;
}

async function readSlice(
  files: NonNullable<CreatePromptEnhancerServiceOptions["fileService"]>, workspacePath: string,
  file: string, start: number, end: number, signal: AbortSignal,
): Promise<PromptEnhanceSlice> {
  const path = await resolveWorkspaceFile(files, workspacePath, file);
  signal.throwIfAborted();
  if (!path) return { text: "context_tool_path_outside_workspace: file_path must stay inside the workspace." };
  let remaining = SLICE_SCAN_BYTES;
  let offset = 0;
  let line = 0;
  let body = "";
  let eof = false;
  let size: number | undefined;
  // readTextFile 默认只返回文件前缀。分页只推进到完整换行，避免跨页 UTF-8/CRLF 被误读为新行或 EOF。
  scan: while (remaining > 0) {
    const length = Math.min(SLICE_PAGE_BYTES, remaining);
    const page = await files.readTextFile({ path, offset, length });
    signal.throwIfAborted();
    size ??= page.totalBytes;
    // 不同文件、错页和跨改写拼出的内容不能沿用原请求的行号、文件名和引用权限。
    if (page.path !== path || page.offset !== offset || page.totalBytes !== size ||
        page.bytesRead > length || (page.truncated && !page.bytesRead)) {
      return { text: "Unexpected file page; range unverified." };
    }
    remaining -= page.bytesRead;
    if (page.isBinary) return { text: clampEnhanceText(`File is binary: ${file}`, SLICE_MAX_CHARS) };
    const content = page.truncated ? page.content.slice(0, page.content.lastIndexOf("\n") + 1) : page.content;
    if (!content && page.truncated) break;
    const lines = content.split(/\r?\n/u);
    if (!content || content.endsWith("\n")) lines.pop();
    for (const text of lines) {
      if (line + 1 >= start) {
        const part = `${body ? "\n" : ""}${line + 1}: ${text}`;
        if (body.length + part.length > SLICE_MAX_CHARS) break scan;
        body += part;
      }
      if (++line === end) break scan;
    }
    if (!page.truncated) { eof = true; break; }
    offset += Buffer.byteLength(content);
  }
  if (!body) return { text: eof
    ? clampEnhanceText(`File ${file} has ${line} lines; start_line=${start} is past EOF.`, SLICE_MAX_CHARS)
    : "Read budget exhausted before a complete requested line. This is not EOF; leave the range unverified." };
  const header = `File: \`${file}:${start}-${line}\`${line < end ? (eof ? " (EOF)" : " (truncated)") : ""}\n`;
  return { text: header.length + body.length <= SLICE_MAX_CHARS ? header + body : body, range: { start, end: line, body } };
}

function isWorkspaceChange(root: string, change: GitFileChange): boolean {
  // Git 按重命名前后任一路径匹配工作区；不能让已移出子目录的目标或误标的相对路径进入增强证据。
  if (change.isUntracked || change.section === "untracked" || !isEnhanceWorkspacePath(change.path)) return false;
  const file = enhanceWorkspaceFile(root, change.path);
  return Boolean(file && file === change.workspaceRelativePath &&
    (change.repoRelativePath === file || change.repoRelativePath.endsWith(`/${file}`)));
}

function verifiedPatch(change: GitFileChange, patch: string): string | undefined {
  // getDiff 会回显请求的 path；Git pathspec 展开、跨目录重命名或临时变为未跟踪文件时，回显不是内容归属证明。
  const expected = change.repoRelativePath;
  const headers = patch.match(/^diff --git .*$/gmu) ?? [];
  if (headers.length > 1 || (headers.length && headers[0] !== `diff --git a/${expected} b/${expected}`)) return undefined;
  if (/^(?:rename|copy) (?:from|to) /mu.test(patch) || (!change.isStaged && /^new file mode /mu.test(patch))) return undefined;
  const start = patch.search(/^@@ /mu);
  if (start < 0) return undefined;
  const preamble = patch.slice(0, start);
  for (const match of preamble.matchAll(/^(---|\+\+\+) (.+)$/gmu)) {
    const path = match[2]!.trimEnd();
    if (path !== "/dev/null" && path !== `${match[1] === "---" ? "a" : "b"}/${expected}`) return undefined;
  }
  // 仓库可能位于 workspace 的上级，只向模型展示本工作区路径与真实 hunk，不带仓库前缀。
  return `# ${change.section}: ${change.workspaceRelativePath}\n${patch.slice(start)}`;
}

async function gatherLiveDiff(
  git: CreatePromptEnhancerServiceOptions["gitService"], files: CreatePromptEnhancerServiceOptions["fileService"],
  request: PromptEnhanceRequest, signal: AbortSignal,
): Promise<string | undefined> {
  signal.throwIfAborted();
  if (!git || !files?.resolvePath) return undefined;
  const { workspacePath } = request;
  const focus = new Set(request.focusFiles);
  let text = "";
  let count = 0;
  for (const sourceId of ["unstaged", "staged"] as const) {
    if (count >= DIFF_FILE_LIMIT || text.length >= PROMPT_ENHANCE_UNCOMMITTED_DIFF_MAX_CHARS) break;
    signal.throwIfAborted();
    try {
      const changes = await git.getChanges({ workspacePath, sourceId });
      signal.throwIfAborted();
      const prioritized = changes
        .filter((change) => (change.section === sourceId || (sourceId === "unstaged" && change.section === "conflicted")) &&
          change.isStaged === (sourceId === "staged") && isWorkspaceChange(workspacePath, change))
        .sort((a, b) => Number(focus.has(b.workspaceRelativePath)) - Number(focus.has(a.workspaceRelativePath)))
        .slice(0, DIFF_FILE_LIMIT - count);
      for (const change of prioritized) {
        signal.throwIfAborted();
        const separator = text ? "\n\n" : "";
        const remaining = PROMPT_ENHANCE_UNCOMMITTED_DIFF_MAX_CHARS - text.length - separator.length;
        if (remaining <= 0) break;
        count += 1;
        if (change.kind !== "deleted" && !(await resolveWorkspaceFile(files, workspacePath, change.path))) continue;
        signal.throwIfAborted();
        const diff = await git.getDiff({ workspacePath, path: change.path, staged: change.isStaged, sourceId });
        signal.throwIfAborted();
        if (diff.path !== change.path || !diff.patch || (diff.availability !== "patch" && diff.availability !== "truncated")) continue;
        const patch = verifiedPatch(change, diff.patch.trim());
        if (patch) text += separator + clampEnhanceText(patch, remaining);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (isDisconnected(error)) throw error;
      log.debug(undefined, "本轮无法读取 Git 变更，跳过该来源", { sourceId });
    }
  }
  return text || undefined;
}

/** Host 只注入已绑定的能力；请求所有权、编译、探索、终稿守卫和统计均由共享增强器负责。 */
export function createPromptEnhancerService(options: CreatePromptEnhancerServiceOptions): PromptEnhancerService {
  const { contextService, fileService, gitService, modelSelection, textGenerator } = options;
  const runner = createPromptEnhanceRunner({
    externalEvidenceProvider: options.externalEvidenceProvider,
    externalEvidenceTimeoutMs: options.externalEvidenceTimeoutMs,
    onListenerError: (type) => log.warn(undefined, "分发提示词增强事件失败", { type }),
    formatError: (error) => error instanceof EnhanceFailure ? error.message
      : isDisconnected(error) ? SERVICE_UNAVAILABLE : "prompt_enhance_failed",
    async prepare(request, signal) {
      const { requestId, workspacePath, workspaceIdentity, remoteSessionId } = request;
      // 模型选择也会等待 IO；等它返回才取开关代，会把等待期间的关开误当作本请求原有的授权。
      const readIndexStatus = createStatusReader(contextService, request);
      const view = await modelSelection.getView().catch(modelFailure);
      signal.throwIfAborted();
      const selection = resolveSelection(request, view);
      if (!selection) throw new EnhanceFailure(request.enhancerModel
        ? "The configured prompt enhancement model is unavailable. Select another in Settings → Context Engine."
        : NO_MODEL_MESSAGE);
      // 选择视图可在多跳期间刷新；模型与连接均绑定发起本次请求的快照。
      const selected = structuredClone(selection);
      return {
        index: contextService,
        readIndexStatus,
        indexFailure,
        gatherDiff: () => gatherLiveDiff(gitService, fileService, request, signal),
        readSlice: fileService?.resolvePath
          ? (file, start, end) => readSlice(fileService, workspacePath, file, start, end, signal)
          : undefined,
        generate: ({ messages, tools, onDelta }) => textGenerator.generateText({
          requestId, workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
          selection: structuredClone(selected), messages, ...(tools ? { tools } : {}), onDelta, signal, stream: true,
        }).catch(modelFailure),
      };
    },
  });
  return {
    onDidEnhanceEvent: (listener) => ({ dispose: runner.subscribe(listener) }),
    enhance: runner.enhance,
    cancel: runner.cancel,
    dispose: runner.dispose,
  };
}
