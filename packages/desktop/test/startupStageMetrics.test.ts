/**
 * 启动阶段埋点回归（Wave 0.3）。
 *
 * 只钉住结构化样本的口径与去重语义：CI 基线脚本按这些字段出数，
 * 字段语义漂了基线就不可比。logger 用 mock 顶掉，避免把 electron 打进 node 测试。
 */
import { describe, expect, it, vi } from "vitest";
import {
  buildStartupStageSample,
  createStartupStageRecorder,
  type StartupStageSample,
} from "../src/main/startupStageMetrics.js";

vi.mock("../src/main/logger.js", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, fromRenderer: () => {} },
}));

const MARKS = { createdAt: 1_000, mainStart: 1_100, appReady: 2_000 };

describe("buildStartupStageSample", () => {
  it("durationMs 相对 appReady，sinceLaunchMs 相对进程创建", () => {
    const sample = buildStartupStageSample({
      stage: "hostReady",
      at: 3_400,
      workspaceKey: "C:/work/app",
      marks: MARKS,
      previous: { stage: "appReady", at: 2_000 },
    });
    expect(sample).toEqual({
      launchId: "1000",
      stage: "hostReady",
      at: 3_400,
      workspaceKey: "C:/work/app",
      sinceLaunchMs: 2_400,
      durationMs: 1_400,
      sincePreviousStageMs: 1_400,
      previousStage: "appReady",
    });
  });

  it("第一段没有前一段，且不会出现负数增量", () => {
    const first = buildStartupStageSample({
      stage: "appReady",
      at: 2_000,
      workspaceKey: null,
      marks: MARKS,
      previous: null,
    });
    expect(first.durationMs).toBe(0);
    expect(first.sincePreviousStageMs).toBeNull();
    expect(first.previousStage).toBeNull();

    // 乱序达成的段（例如无历史 workspace 时 agentReady 晚于 inputReady）也只报非负增量。
    const late = buildStartupStageSample({
      stage: "agentReady",
      at: 1_500,
      workspaceKey: null,
      marks: MARKS,
      previous: { stage: "inputReady", at: 4_000 },
    });
    expect(late.durationMs).toBe(0);
    expect(late.sincePreviousStageMs).toBe(0);
  });
});

describe("createStartupStageRecorder", () => {
  it("每个阶段只记首次，重复上报直接丢弃", () => {
    const emitted: StartupStageSample[] = [];
    const recorder = createStartupStageRecorder({
      marks: () => MARKS,
      emit: (sample) => emitted.push(sample),
      now: () => 3_000,
    });

    expect(recorder.mark("hostReady", { workspaceKey: "ws" })?.stage).toBe("hostReady");
    expect(recorder.mark("hostReady", { workspaceKey: "ws" })).toBeNull();
    expect(recorder.recordedStages()).toEqual(["hostReady"]);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.workspaceKey).toBe("ws");
  });

  it("段间增量按达成顺序累计，后到的段接着上一段算", () => {
    const emitted: StartupStageSample[] = [];
    let clock = 2_000;
    const recorder = createStartupStageRecorder({
      marks: () => MARKS,
      emit: (sample) => emitted.push(sample),
      now: () => clock,
    });

    recorder.mark("appReady");
    clock = 3_000;
    recorder.mark("firstFrame");
    clock = 3_500;
    recorder.mark("inputReady");

    expect(emitted.map((sample) => sample.stage)).toEqual([
      "appReady",
      "firstFrame",
      "inputReady",
    ]);
    expect(emitted[1]?.sincePreviousStageMs).toBe(1_000);
    expect(emitted[2]?.sincePreviousStageMs).toBe(500);
    expect(emitted[2]?.previousStage).toBe("firstFrame");
  });
});
