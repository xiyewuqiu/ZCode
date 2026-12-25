/**
 * 启动阶段埋点（Wave 0.3，docs/specs/desktop-agent-evolution.md §5）。
 *
 * 只做一件事：把五个启动阶段按**同一时间轴**写成结构化日志行，供 docs/performance/startup-stages.md
 * 里的基线脚本解析。没有遥测后端、没有 IPC 协议改动、也没有同步 IO：
 * 每个阶段只在首次达成时算一次 Date.now() 并交给既有的 main logger（异步批量落盘）。
 *
 * 五个阶段：
 *   appReady  → main `app.whenReady`（desktopLaunchMarks 已有 T2）
 *   hostReady → 窗口 Host 上报本地数据库/服务初始化完成（DatabaseStartupState.phase === "ready"）
 *   agentReady→ Host 上报 Agent 首次通过模型执行门禁（HostResponseTypes.AgentProcessReady）
 *   firstFrame→ 主窗口首帧可显示（BrowserWindow ready-to-show / did-finish-load 先到者）
 *   inputReady→ 主窗口 composer 输入框真正可用（一次性 DOM 探针，见 desktopWindowLifecycle）
 *
 * 时间轴口径：`durationMs` 一律相对 appReady（第 0 段），`sinceLaunchMs` 相对进程创建。
 * 跨进程/跨窗口对时不需要额外握手：所有时间戳都是 epoch ms。
 */
import { resolveWorkspaceKey } from "@zcode/shared";
import { getMainLaunchPartialMarks } from "./desktopLaunchMarks.js";
import { logger } from "./logger.js";

export const STARTUP_STAGES = [
  "appReady",
  "hostReady",
  "agentReady",
  "firstFrame",
  "inputReady",
] as const;

export type StartupStage = (typeof STARTUP_STAGES)[number];

export interface StartupStageSample {
  /** 同一进程启动可对时的事件行标识（= 进程创建时间 epoch ms） */
  launchId: string;
  stage: StartupStage;
  /** 达成时刻（epoch ms），跨进程/跨窗口直接可比 */
  at: number;
  /** 工作区身份 key（identity 优先，其次路径）；与启动整体无关的阶段为 null */
  workspaceKey: string | null;
  /** 相对进程创建 */
  sinceLaunchMs: number;
  /** 相对 appReady；appReady 自己为 0 */
  durationMs: number;
  /** 上一段（按达成顺序）与本段之间的增量；第一段为 null */
  sincePreviousStageMs: number | null;
  previousStage: StartupStage | null;
}

export interface StartupStageMarks {
  createdAt: number;
  mainStart: number;
  appReady: number;
}

/**
 * 纯计算：给定时间点和上一段，产出结构化样本。抽出来是为了让段间增量口径能被单测钉住。
 */
export function buildStartupStageSample(input: {
  stage: StartupStage;
  at: number;
  workspaceKey: string | null;
  marks: StartupStageMarks;
  previous: { stage: StartupStage; at: number } | null;
}): StartupStageSample {
  const { stage, at, workspaceKey, marks, previous } = input;
  return {
    launchId: String(marks.createdAt),
    stage,
    at,
    workspaceKey,
    sinceLaunchMs: Math.max(0, at - marks.createdAt),
    // appReady 之前就达成的段（理论上只有 appReady 自己）按 0 处理，不产生负数。
    durationMs: Math.max(0, at - marks.appReady),
    sincePreviousStageMs: previous ? Math.max(0, at - previous.at) : null,
    previousStage: previous?.stage ?? null,
  };
}

export interface StartupStageRecorder {
  /** 首次达成才写入；同一阶段重复上报直接丢弃（多窗口、renderer reload 都走这里）。 */
  mark(stage: StartupStage, context?: { workspaceKey?: string | null }): StartupStageSample | null;
  /** 已记录的阶段（诊断/测试用） */
  recordedStages(): readonly StartupStage[];
}

export function createStartupStageRecorder(options: {
  marks: () => StartupStageMarks;
  emit: (sample: StartupStageSample) => void;
  now?: () => number;
}): StartupStageRecorder {
  const now = options.now ?? Date.now;
  const recorded = new Set<StartupStage>();
  let previous: { stage: StartupStage; at: number } | null = null;

  return {
    mark(stage, context) {
      if (recorded.has(stage)) {
        return null;
      }
      recorded.add(stage);
      const sample = buildStartupStageSample({
        stage,
        at: now(),
        workspaceKey: context?.workspaceKey ?? null,
        marks: options.marks(),
        previous,
      });
      previous = { stage, at: sample.at };
      options.emit(sample);
      return sample;
    },
    recordedStages() {
      return [...recorded];
    },
  };
}

/** main 进程共享记录器：所有阶段都从主进程这一侧观测，时间轴天然一致。 */
const mainRecorder = createStartupStageRecorder({
  marks: () => getMainLaunchPartialMarks(),
  emit: (sample) => {
    // 单行 JSON、固定前缀：方便 grep 与 CI 基线脚本按行解析。
    logger.info(`[startup-stage] ${JSON.stringify(sample)}`);
  },
});

export function markStartupStage(
  stage: StartupStage,
  context?: { workspacePath?: string | null; workspaceIdentity?: string | null },
): StartupStageSample | null {
  // 与仓库口径一致：身份 key = identity 优先，否则路径（AGENTS.md Workspace Identity）。
  const workspacePath = context?.workspacePath?.trim() ?? "";
  const workspaceIdentity = context?.workspaceIdentity?.trim() ?? "";
  const workspaceKey = workspacePath
    ? resolveWorkspaceKey({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      })
    : workspaceIdentity || null;
  return mainRecorder.mark(stage, { workspaceKey });
}
