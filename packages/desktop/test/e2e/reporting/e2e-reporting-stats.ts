import { conversationOpenTimingSchema } from "@zcode/shared/zcode-protocol-v4";
import type { ProcessMetricSample, RendererPerformanceSample } from "./e2e-reporting-types.js";

const MAX_ATTACH_SAMPLES = 64;
const STARTUP_TIMES = [
  "rendererStartMs",
  "reactCommitMs",
  "hostAttachedMs",
  "firstPaintMs",
  "firstContentfulPaintMs",
  "firstFrameMs",
  "inputReadyMs",
  "firstComposerInputMs",
  "processToMainMs",
  "mainToAppReadyMs",
  "appReadyToLoadUrlMs",
  "loadUrlToRendererMs",
  "appReadyToFirstFrameMs",
  "appReadyToInputReadyMs",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDuration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** 页面对象不是产物合同。逐字段收窄，避免把 URL、错误文本或未来新增的业务属性带入采样。 */
export function readRendererPerformance(value: unknown): RendererPerformanceSample | undefined {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !isRecord(value.startup) ||
    typeof value.timeOrigin !== "number" ||
    !Number.isFinite(value.timeOrigin) ||
    value.timeOrigin <= 0 ||
    !Array.isArray(value.sessionAttach)
  ) return;
  const startup: Record<string, number> = {};
  for (const key of STARTUP_TIMES) {
    const time = value.startup[key];
    if (isDuration(time)) startup[key] = time;
  }
  if (startup.rendererStartMs === undefined) return;
  const sessionAttach: RendererPerformanceSample["sessionAttach"] = [];
  for (const entry of value.sessionAttach.slice(-MAX_ATTACH_SAMPLES)) {
    if (!isRecord(entry)) continue;
    const { sequence, durationMs, scope, status, mode } = entry;
    if (
      !isDuration(sequence) || sequence === 0 ||
      !isDuration(durationMs) || (scope !== "local" && scope !== "remote")
    ) continue;
    if (status === "failed") sessionAttach.push({ sequence, durationMs, scope, status });
    if (status === "ack" && (mode === "resume" || mode === "snapshot")) {
      const timing = entry.openTiming === undefined
        ? undefined
        : conversationOpenTimingSchema.safeParse(entry.openTiming);
      sessionAttach.push({
        sequence, durationMs, scope, status, mode,
        openTiming: timing?.success ? timing.data : undefined,
      });
    }
  }
  return { version: 1, timeOrigin: value.timeOrigin, startup, sessionAttach };
}

function percentiles(values: number[]) {
  const count = values.length;
  if (!count) return { count };
  values.sort((a, b) => a - b);
  return { count, p50Ms: values[Math.ceil(count * 0.5) - 1], p90Ms: values[Math.ceil(count * 0.9) - 1] };
}

interface RendererDocument {
  windowKey: string;
  timeOrigin: number;
  startup: Record<string, number>;
  attaches: Map<number, RendererPerformanceSample["sessionAttach"][number]>;
}

function summarizeTime(docs: RendererDocument[], key: (typeof STARTUP_TIMES)[number]) {
  const values = docs.map((doc) => doc.startup[key]).filter(isDuration);
  return { ...percentiles(values), missing: docs.length - values.length };
}

function summarizeLoad(docs: RendererDocument[]) {
  return {
    documentCount: docs.length,
    // 各项分位数可以来自不同文档；只有同代三个独立观测都存在才算证据齐全，不假定事件顺序。
    allThreeCount: docs.filter(({ startup }) =>
      startup.firstFrameMs !== undefined && startup.inputReadyMs !== undefined &&
      startup.firstComposerInputMs !== undefined,
    ).length,
    firstFrameMs: summarizeTime(docs, "firstFrameMs"),
    inputReadyMs: summarizeTime(docs, "inputReadyMs"),
    firstComposerInputMs: summarizeTime(docs, "firstComposerInputMs"),
  };
}

function summarizeStartupByLoad(docs: RendererDocument[]) {
  // 首尾采样不保证覆盖每代。缺少进程段不等于重挂，必须在同窗观测到更早一代也建成了连接。
  const firstAttachedOrigin = new Map<string, number>();
  for (const { windowKey, timeOrigin, startup } of docs) {
    if (startup.hostAttachedMs === undefined) continue;
    const first = firstAttachedOrigin.get(windowKey);
    if (first === undefined || timeOrigin < first) firstAttachedOrigin.set(windowKey, timeOrigin);
  }
  const initialWindow: RendererDocument[] = [];
  const sameWindowReattach: RendererDocument[] = [];
  const unclassified: RendererDocument[] = [];
  for (const doc of docs) {
    const { startup, windowKey, timeOrigin } = doc;
    const first = firstAttachedOrigin.get(windowKey);
    // Renderer 仅在首载写入完整的 T1→T4 段。T0 退化时可缺失，不能用 Main 的窗口事件补点。
    if (startup.mainToAppReadyMs !== undefined && startup.appReadyToLoadUrlMs !== undefined &&
        startup.loadUrlToRendererMs !== undefined) {
      initialWindow.push(doc);
    } else if (startup.hostAttachedMs !== undefined && first !== undefined && first < timeOrigin) {
      sameWindowReattach.push(doc);
    } else {
      unclassified.push(doc);
    }
  }
  return {
    initialWindow: summarizeLoad(initialWindow),
    sameWindowReattach: summarizeLoad(sameWindowReattach),
    unclassified: summarizeLoad(unclassified),
  };
}

export function summarizeRendererPerformance(samples: ProcessMetricSample[]) {
  const documents = new Map<string, RendererDocument>();
  for (const sample of samples) {
    if (typeof sample.workerId !== "string" || !sample.workerId.trim() ||
        !isDuration(sample.mainPid) || sample.mainPid === 0) continue;
    for (const win of sample.windows ?? []) {
      const snapshot = readRendererPerformance(win.rendererPerformance);
      if (!snapshot || !isDuration(win.id) || win.id === 0) continue;
      // 同一 worker 可以重启 Electron；同一个窗口也能原地 reload，不能只用 pid 或窗口号合并。
      const windowKey = JSON.stringify([sample.workerId, sample.mainPid, win.id]);
      const key = `${windowKey}:${snapshot.timeOrigin}`;
      let doc = documents.get(key);
      if (!doc) {
        doc = { windowKey, timeOrigin: snapshot.timeOrigin, startup: {}, attaches: new Map() };
        documents.set(key, doc);
      }
      Object.assign(doc.startup, snapshot.startup);
      for (const row of snapshot.sessionAttach) doc.attaches.set(row.sequence, row);
    }
  }
  if (!documents.size) return;
  const docs = [...documents.values()];
  const startup = Object.fromEntries(STARTUP_TIMES.map((key) => [key, summarizeTime(docs, key)]));
  const completed = docs.flatMap((doc) => [...doc.attaches.values()]);
  const ack = completed.filter((row) => row.status === "ack");
  return {
    documentCount: docs.length,
    startup,
    startupByLoad: summarizeStartupByLoad(docs),
    sessionAttach: {
      ...percentiles(ack.map((row) => row.durationMs)),
      failed: completed.length - ack.length,
      missing: docs.reduce((sum, doc) => sum + Math.max(0, ...doc.attaches.keys()) - doc.attaches.size, 0),
    },
  };
}

export interface NumericStats {
  mean: number;
  peak: number;
  p95: number;
  sampleCount: number;
}

export const BYTES_PER_KB = 1024;
export const BYTES_PER_MB = 1024 * 1024;

export function numericStats(values: number[]): NumericStats {
  const finiteValues = values.filter((value) => Number.isFinite(value));
  if (finiteValues.length === 0) {
    return { mean: 0, peak: 0, p95: 0, sampleCount: 0 };
  }

  const sorted = [...finiteValues].sort((left, right) => left - right);
  const p95Index = Math.min(
    sorted.length - 1,
    Math.ceil(sorted.length * 0.95) - 1,
  );
  const total = finiteValues.reduce((sum, value) => sum + value, 0);
  return {
    mean: round(total / finiteValues.length),
    peak: round(sorted.at(-1) ?? 0),
    p95: round(sorted[Math.max(0, p95Index)] ?? 0),
    sampleCount: finiteValues.length,
  };
}

export function parsePercent(raw: string | undefined) {
  if (!raw) {
    return 0;
  }
  const value = Number(raw.replace("%", "").trim());
  return Number.isFinite(value) ? value : 0;
}

export function parseBytePair(raw: string | undefined) {
  const [left, right] = (raw ?? "").split("/").map((part) => part.trim());
  return {
    left: parseByteValue(left),
    right: parseByteValue(right),
  };
}

function round(value: number, digits = 2) {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function parseByteValue(raw: string | undefined) {
  if (!raw) {
    return 0;
  }

  const match = /^([\d.]+)\s*([KMGT]?i?B|B)$/iu.exec(raw.trim());
  if (!match) {
    return 0;
  }

  const value = Number(match[1]);
  if (!Number.isFinite(value)) {
    return 0;
  }

  const unit = (match[2] ?? "B").toLowerCase();
  const multipliers: Record<string, number> = {
    b: 1,
    gb: 1000 ** 3,
    gib: 1024 ** 3,
    kb: 1000,
    kib: 1024,
    mb: 1000 ** 2,
    mib: 1024 ** 2,
    tb: 1000 ** 4,
    tib: 1024 ** 4,
  };
  return value * (multipliers[unit] ?? 1);
}
