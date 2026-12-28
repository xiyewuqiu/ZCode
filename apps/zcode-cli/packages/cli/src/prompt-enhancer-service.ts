import { open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import {
  classifyPromptEnhanceIndexStatus,
  createPromptEnhanceRunner,
  enhanceWorkspaceFile,
  getContextEngine,
  isContextIndexDisabledError,
  isContextIndexEnabledForWorkspace,
  type PromptEnhanceSlice,
} from "@zcode/core";
import type { ModelInputMessage, ModelToolCall, ModelToolContract } from "@zcode/contracts";
import type { CliPromptEnhancerService } from "@zcode/bootstrap";
import type { PromptEnhanceExternalEvidenceProvider, PromptEnhanceIndexStatus, PromptEnhanceRequest } from "@zcode/shared";

const SLICE_MAX_CHARS = 8_000;
const SLICE_SCAN_BYTES = 4 * 1024 * 1024;

type CliModelOutput = { text: string; toolCalls?: ModelToolCall[]; finishReason?: string };

export type PromptEnhanceGenerateText = (input: {
  abortSignal: AbortSignal;
  enhancerModel?: PromptEnhanceRequest["enhancerModel"];
  messages: ModelInputMessage[];
  tools?: ModelToolContract[];
  stream?: boolean;
  onTextDelta?: (text: string) => void;
}) => Promise<string | CliModelOutput>;

export function createCliPromptEnhancerService(input: {
  generateText: PromptEnhanceGenerateText;
  contextIndexRoot?: string;
  externalEvidenceProvider?: PromptEnhanceExternalEvidenceProvider;
  externalEvidenceTimeoutMs?: number;
}): CliPromptEnhancerService {
  const { contextIndexRoot, generateText, externalEvidenceProvider, externalEvidenceTimeoutMs } = input;
  const runner = createPromptEnhanceRunner({
    externalEvidenceProvider,
    externalEvidenceTimeoutMs,
    formatError: (error) => error instanceof Error ? error.message : String(error),
    prepare({ workspacePath, enhancerModel }, signal) {
      // 只借当前工作区和索引根的一代 facade；关开后拒借也不能改用另一代重跑旧草稿。
      const { engine, failure } = resolveCliContextEngine(workspacePath, contextIndexRoot);
      return {
        index: engine ? {
          query: (query) => engine.queryContext(query),
          queryLineage: (query) => engine.queryLineage(query),
          // 结束增强等待并不会停止索引读取；快速路径和工具调用都借用本次请求的取消信号。
          getRepoSymbolMap: (query, querySignal = signal) => engine.getRepoSymbolMap(query, querySignal),
          traceReferences: (query, querySignal = signal) => engine.traceReferences(query, querySignal),
        } : undefined,
        readIndexStatus: () => engine ? readCliIndexStatus(engine, workspacePath, contextIndexRoot) : failure,
        indexFailure,
        readSlice: (file, start, end) => readCliSlice(workspacePath, file, start, end, signal),
        async generate({ messages, tools, onDelta }) {
          const result = await generateText({
            abortSignal: signal, messages, ...(tools ? { tools } : {}), stream: true, onTextDelta: onDelta,
            ...(enhancerModel ? { enhancerModel: { ...enhancerModel } } : {}),
          });
          return normalizeCliModelOutput(result, Boolean(tools?.length));
        },
      };
    },
  });
  return { enhance: runner.enhance, cancel: runner.cancel, onDidEnhanceEvent: runner.subscribe };
}

export function normalizeCliModelOutput(
  raw: string | CliModelOutput,
  allowTools: boolean,
  receivedStreamDelta = false,
): CliModelOutput {
  const result: CliModelOutput = typeof raw === "string" ? { text: raw } : raw;
  const { finishReason, toolCalls } = result;
  // 旧生成器只返回整包正文；真实模型流必须有成功的终态，不能把断流、截断或拒答当作终稿。
  const legacy = finishReason === undefined && !receivedStreamDelta;
  const toolStep = allowTools && Boolean(toolCalls?.length);
  if (!legacy && finishReason !== "stop" && !(finishReason === "tool-calls" && toolStep)) {
    throw new Error("Prompt enhancement ended before the model completed its response.");
  }
  if (toolCalls?.length && !allowTools) throw new Error("Unexpected tool call in the final prompt.");
  return result;
}

type CliEngine = ReturnType<typeof getContextEngine>;

function indexFailure(error: unknown): PromptEnhanceIndexStatus {
  return isContextIndexDisabledError(error) ? "index_disabled" : "unavailable";
}

function readCliIndexStatus(
  engine: CliEngine, workspacePath: string, contextIndexRoot?: string,
): PromptEnhanceIndexStatus | undefined {
  try {
    const snapshot = engine.getStatus(workspacePath);
    // CLI 入口是本机 cwd；不可把同名远端身份、另一 worktree 的快照当成本轮 ready 的依据。
    const matches = (path: string) => isAbsolute(path) && !relative(workspacePath, path);
    if (!snapshot || !matches(snapshot.workspacePath) ||
        (snapshot.worktreeKey && !matches(snapshot.worktreeKey)) ||
        (snapshot.workspaceIdentity && !matches(snapshot.workspaceIdentity)) ||
        (snapshot.hostKey && snapshot.hostKey !== "local")) return "unavailable";
    return classifyPromptEnhanceIndexStatus(snapshot);
  } catch (error) {
    // 在途关闭和关后重开都会使旧 facade 拒借；只读开关区分当前未启用与旧代失效。
    if (!isContextIndexEnabledForWorkspace({ workspaceRoot: workspacePath, contextIndexRoot })) return "index_disabled";
    return indexFailure(error);
  }
}

function resolveCliContextEngine(workspacePath: string, contextIndexRoot?: string) {
  try {
    return { engine: getContextEngine({ workspaceRoot: workspacePath, contextIndexRoot }), failure: undefined };
  } catch (error) {
    return { engine: null, failure: indexFailure(error) };
  }
}

async function readCliSlice(
  workspacePath: string, file: string, start: number, end: number, signal: AbortSignal,
): Promise<PromptEnhanceSlice> {
  const [realRoot, target] = await Promise.all([realpath(workspacePath), realpath(resolve(workspacePath, file))]);
  signal.throwIfAborted();
  if (!enhanceWorkspaceFile(realRoot, target)) return { text: "Error: path outside workspace" };
  const handle = await open(target, "r");
  try {
    return await readCliSliceFromHandle(handle, file, start, end, signal);
  } finally {
    await handle.close();
  }
}

/** 只借本次已打开的文件；句柄的关闭由调用方负责。 */
export async function readCliSliceFromHandle(
  handle: Pick<FileHandle, "stat" | "read">, file: string, start: number, end: number, signal: AbortSignal,
): Promise<PromptEnhanceSlice> {
  signal.throwIfAborted();
  const stat = await handle.stat();
  signal.throwIfAborted();
  if (!stat.isFile()) return { text: "File read failed; range unverified." };
  // 修复原因（2026-12-28）：正数短读不是 EOF。沿原句柄按实读偏移续读，另探一字节，不把增长部分拼入正文。
  const budget = Math.min(stat.size, SLICE_SCAN_BYTES);
  const buffer = Buffer.allocUnsafe(budget + 1);
  let observed = 0;
  while (observed < buffer.length) {
    const { bytesRead } = await handle.read(buffer, observed, buffer.length - observed, observed);
    signal.throwIfAborted();
    if (!bytesRead) break;
    observed += bytesRead;
  }
  const finalStat = await handle.stat();
  signal.throwIfAborted();
  const bytes = Math.min(observed, budget);
  if (bytes > finalStat.size) return { text: "File changed during read; range unverified." };
  const prefix = observed > budget || bytes < finalStat.size;
  let raw = buffer.toString("utf8", 0, bytes);
  if (looksLikeBinaryText(raw)) return { text: `File is binary: ${file}` };
  if (prefix) raw = raw.slice(0, raw.lastIndexOf("\n") + 1);
  const lines = raw.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  const numbered = lines.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`).join("\n");
  // 修复原因（2026-12-28）：截断行只露出行号也会被引用守卫当成整行；先扣标记，再退到完整行边界。
  const marker = "\n…（截断）";
  const truncated = prefix || numbered.length > SLICE_MAX_CHARS;
  const limit = truncated ? SLICE_MAX_CHARS - marker.length : SLICE_MAX_CHARS;
  const body = numbered.length <= limit ? numbered : numbered.slice(0, Math.max(0, numbered.lastIndexOf("\n", limit)));
  if (!body) return { text: truncated ? "…（截断） Read budget exhausted; range unverified." : "" };
  const count = body.split("\n").length;
  return { text: truncated ? body + marker : body, range: { start, end: start + count - 1, body } };
}

function looksLikeBinaryText(raw: string): boolean {
  if (raw.length === 0) return false;
  let replacements = 0;
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    if (code === 0x0000) return true;
    if (code === 0xfffd) replacements += 1;
  }
  return replacements / raw.length > 0.02;
}
