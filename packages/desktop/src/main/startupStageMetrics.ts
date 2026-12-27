/**
 * Main 进程启动回调的首次达成时间，口径见 docs/performance/startup-stages.md。
 * firstFrame 是窗口事件，inputReady 是挂载探针；均不能替代 Renderer 的业务帧和可编辑性采样。
 */
import { getMainProcessMarks } from "./desktopLaunchMarks.js";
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
  /** 同一进程的启动锚点（epoch ms，取不到创建时间时为 T1） */
  launchId: string;
  stage: StartupStage;
  /** Main 观测时刻（epoch ms） */
  at: number;
  /** 保留旧样本结构；生产记录器不采集身份或路径。 */
  workspaceKey: string | null;
  /** 相对启动锚点 */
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

/** 纯计算：给定时间点和上一段，产出结构化样本。 */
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
      if (recorded.has(stage)) return null;
      const marks = options.marks();
      const { createdAt, mainStart, appReady } = marks;
      if (
        !Number.isFinite(createdAt) || !Number.isFinite(mainStart) || !Number.isFinite(appReady) ||
        createdAt <= 0 || createdAt > mainStart || mainStart > appReady
      ) return null;
      // 二次读钟会让 appReady 自己也产生耗时；系统时钟回拨则不能用 0 占掉首次样本。
      const at = stage === "appReady" ? appReady : now();
      if (!Number.isFinite(at) || at < (previous?.at ?? appReady)) return null;
      recorded.add(stage);
      const sample = buildStartupStageSample({
        stage,
        at,
        workspaceKey: context?.workspaceKey ?? null,
        marks,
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

const mainRecorder = createStartupStageRecorder({
  marks: getMainProcessMarks,
  emit: (sample) => {
    // 既有日志会写控制台，队列满时还会同步落盘。先固定样本，再让出启动回调栈。
    Object.freeze(sample);
    setImmediate(() => {
      try {
        logger.info(`[startup-stage] ${JSON.stringify(sample)}`);
      } catch {
        // 日志出口不可用时丢弃该条，不递归写日志或影响应用存活。
      }
    }).unref();
  },
});

export function markStartupStage(
  stage: StartupStage,
  _context?: { workspacePath?: string | null; workspaceIdentity?: string | null },
): StartupStageSample | null {
  // 保留调用签名；按进程去重不需要工作区，不在每次 Host 通知时解析或落盘路径。
  return mainRecorder.mark(stage);
}
