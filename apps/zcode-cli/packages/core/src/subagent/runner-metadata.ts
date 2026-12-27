import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
  SessionId,
  SubagentRunRequest,
} from "@zcode/contracts";
import type { AgentProfile } from "./profile.js";

interface SubagentMetadataLifecycle {
  agentId: string;
  childSessionId: SessionId;
  metadataFile: string;
  outputFile: string;
  taskOutputFile: string;
  profile: AgentProfile;
  startedAt: number;
  canWriteReport?: () => boolean;
  canWriteMetadata?: () => boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function writeTextFile(path: string, content: string, canWrite?: () => boolean): Promise<void> {
  // 终态 metadata 排队和 mkdir 都会让出执行权，旧代只排空已发起的 I/O。
  if (canWrite && !canWrite()) return;
  await mkdir(dirname(path), { recursive: true });
  if (canWrite && !canWrite()) return;
  await writeFile(path, content, "utf8");
}

export type SubagentRunMetadataStatus = "running" | "parked" | "completed" | "failed" | "stopped";
const SUBAGENT_RUN_METADATA_STATUSES = new Set<string>([
  "running",
  "parked",
  "completed",
  "failed",
  "stopped",
]);

export interface SubagentRunMetadata {
  status: SubagentRunMetadataStatus;
  /** 最近一次 SendMessage 恢复的时间（毫秒）；同一个 agentId 之前那次运行的通知早于它。 */
  resumedAt?: number;
  /** 终态写下的时间（毫秒）。 */
  completedAt?: number;
  /** 以下字段供冷恢复后的 SendMessage 重建 task 快照；旧文件或格式不对时缺省。 */
  childSessionId?: SessionId;
  description?: string;
  parentSessionId?: string;
  profileId?: string;
}

/** Agent 工具结算时一起写进 part.metadata 的结构化事实（后台启动另有 background）。 */
export type StructuredSubagentFacts = Record<string, unknown> & {
  agentId: string;
  childSessionId: string;
  outputFile: string;
};

/**
 * Agent part 是否带 Agent 工具结算写下的结构化事实：agentId、childSessionId、outputFile 三项都在才是新 part，
 * 只读这些字段；否则是升级前写下的旧 part，按原来的逻辑读启动回执文本。子会话目录查询（bootstrap）与恢复时的
 * 崩溃对账共用这一个判据，同一个 part 在界面投影与给模型的提醒里不会一边按新、一边按旧。
 */
export function hasStructuredSubagentFacts(
  partMetadata: unknown,
): partMetadata is StructuredSubagentFacts {
  if (!partMetadata || typeof partMetadata !== "object") return false;
  const metadata = partMetadata as Record<string, unknown>;
  return (
    typeof metadata.agentId === "string" &&
    typeof metadata.childSessionId === "string" &&
    typeof metadata.outputFile === "string"
  );
}

/**
 * 读 Agent 输出目录里 metadata.json 记下的最近一次执行状态。它是唯一跨进程保留的终态：启动和
 * SendMessage 恢复时写 running，完成、失败、停止（含 runtime 正常关闭时的统一停止）时改写；
 * 进程意外退出时停在 running。SubagentStopped 等事件只在进程内存的 event store 里，新进程读不到。
 * 新 part（Agent part 上记有结构化 outputFile）的读取入口：恢复期间的对账（core）、子代理投影（bootstrap 的
 * sessions 查询、TUI 观察）与冷恢复后的 SendMessage 共用它。路径只用 part 上记下的输出文件（metadata.json 在
 * 同一目录），不按当前存储配置推算：用户之后改了存储配置也能找到。没有结构化字段的旧 part 用
 * readLegacySubagentRunMetadata。
 * 读不到、格式不对或不属于这个 Agent 时返回 undefined，由调用方按其它事实判断。
 */
export async function readSubagentRunMetadata(input: {
  agentId: string;
  outputFile: string;
}): Promise<SubagentRunMetadata | undefined> {
  return readMetadataIn(dirname(input.outputFile), input.agentId);
}

// 修复原因（2026-12-27）：拆分后旧记录读取和 runner 启动都要解析输出根目录，共用原规则以免路径分叉。
export function resolveAgentOutputRootDir(outputRootDir: string | undefined): string {
  return outputRootDir ?? join(tmpdir(), "zcode-agents");
}

/**
 * 没有结构化字段的旧 Agent part（升级前写下）用的读取入口，逻辑与引入结构化字段之前一模一样：
 * 启动回执里的 output_file 优先，读不到时再按 runner 的目录布局 `<outputRootDir>/<父会话>/<agentId>` 找。
 * 修复原因（2026-11-11，!3624 评审 CR-01）：只按结构化 outputFile 读时，升级前的后台 Agent 读不到
 * metadata.json，冷查询里被正常停止的旧 Agent 不再显示为 cancelled。新 part 不走这里。
 */
export async function readLegacySubagentRunMetadata(input: {
  agentId: string;
  outputFile?: string;
  outputRootDir?: string;
  parentSessionId: string;
}): Promise<SubagentRunMetadata | undefined> {
  const conventionalDir = join(
    resolveAgentOutputRootDir(input.outputRootDir),
    input.parentSessionId,
    input.agentId,
  );
  const outputDirs = input.outputFile
    ? [dirname(input.outputFile), conventionalDir]
    : [conventionalDir];
  for (const outputDir of new Set(outputDirs)) {
    const metadata = await readMetadataIn(outputDir, input.agentId);
    if (metadata) return metadata;
  }
  return undefined;
}

async function readMetadataIn(
  outputDir: string,
  agentId: string,
): Promise<SubagentRunMetadata | undefined> {
  try {
    const metadata = JSON.parse(await readFile(join(outputDir, "metadata.json"), "utf8")) as Record<
      string,
      unknown
    >;
    if (metadata.agentId !== agentId || typeof metadata.status !== "string") {
      return undefined;
    }
    if (!SUBAGENT_RUN_METADATA_STATUSES.has(metadata.status)) return undefined;
    const resumedAt = isoTimeMs(metadata.resumedAt);
    const completedAt = isoTimeMs(metadata.completedAt);
    const childSessionId = nonEmptyString(metadata.childSessionId);
    const description = nonEmptyString(metadata.description);
    const parentSessionId = nonEmptyString(metadata.parentSessionId);
    const profileId = nonEmptyString(metadata.profileId);
    return {
      status: metadata.status as SubagentRunMetadataStatus,
      ...(resumedAt !== undefined ? { resumedAt } : {}),
      ...(completedAt !== undefined ? { completedAt } : {}),
      ...(childSessionId ? { childSessionId: childSessionId as SessionId } : {}),
      ...(description ? { description } : {}),
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(profileId ? { profileId } : {}),
    };
  } catch {
    return undefined;
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isoTimeMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : time;
}

export async function writeAgentMetadataFile(
  lifecycle: SubagentMetadataLifecycle,
  request: SubagentRunRequest,
  status: "running" | "completed" | "failed" | "stopped",
  extra: Record<string, unknown> = {},
  capturePrevious?: (text: string) => void,
): Promise<void> {
  await writeMetadataInOrder(lifecycle.metadataFile, async () => {
    // 必须和覆盖写在同一串行段：既不能读到半份旧 metadata，也不能越过 Stop 的写入。
    if (capturePrevious) {
      try {
        capturePrevious(await readFile(lifecycle.metadataFile, "utf8"));
      } catch (error) {
        // 有热登记但旧产物缺失时仍允许续接；其它读取故障不能冒充「从未有过文件」。
        if (!isRecord(error) || error.code !== "ENOENT") throw error;
      }
    }
    await writeTextFile(
      lifecycle.metadataFile,
      `${JSON.stringify(
        {
          agentId: lifecycle.agentId,
          childSessionId: lifecycle.childSessionId,
          createdAt: new Date(lifecycle.startedAt).toISOString(),
          cwd: request.workingDirectory,
          description: request.description,
          metadataFile: lifecycle.metadataFile,
          outputFile: lifecycle.outputFile,
          parentSessionId: request.sessionId,
          parentToolUseId: request.parentToolCallId,
          profileId: lifecycle.profile.name,
          profileSnapshot: lifecycle.profile,
          prompt: request.prompt,
          status,
          taskOutputFile: lifecycle.taskOutputFile,
          updatedAt: new Date().toISOString(),
          workspaceRoot: request.workspaceRoot,
          ...extra,
        },
        null,
        2,
      )}\n`,
      status === "running" ? lifecycle.canWriteMetadata : lifecycle.canWriteReport,
    );
  });
}

/**
 * 只改 metadata.json 的 status（parked / running），其余字段（含 SendMessage 恢复时记下的 resumedAt）保持不变。
 * 已写下终态时不改。
 */
export function rewriteAgentMetadataStatus(
  lifecycle: SubagentMetadataLifecycle,
  status: "running" | "parked",
): Promise<void> {
  return writeMetadataInOrder(lifecycle.metadataFile, async () => {
    const current: unknown = JSON.parse(await readFile(lifecycle.metadataFile, "utf8"));
    if (!isRecord(current) || (current.status !== "running" && current.status !== "parked")) return;
    await writeTextFile(
      lifecycle.metadataFile,
      `${JSON.stringify({ ...current, status, updatedAt: new Date().toISOString() }, null, 2)}\n`,
      lifecycle.canWriteMetadata,
    );
  });
}

// metadata.json 的写入按调用顺序执行。parked / running 的改写由回调发起、不被等待，不能晚于之后的终态写入落盘。
const metadataWrites = new Map<string, Promise<void>>();

// 修复原因（2026-12-27）：runner 的续接回滚和停止写入也必须排在同一文件的状态改写之后。
export function writeMetadataInOrder(path: string, write: () => Promise<void>): Promise<void> {
  const next = (metadataWrites.get(path) ?? Promise.resolve()).then(write, write);
  metadataWrites.set(path, next);
  const forget = (): void => {
    if (metadataWrites.get(path) === next) metadataWrites.delete(path);
  };
  next.then(forget, forget);
  return next;
}

