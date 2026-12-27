// 会话派生（分叉 / 编辑前分叉）的常驻 Selection 推导回归。
// Bug：加速中的会话分叉后没有把原模型带过去——分叉点消息记录的是加速卡的单轮执行
// Selection（highspeed-card-spec §5），旧实现把它当成会话选型继承给 child。
import { describe, expect, it } from "vitest";
import { HIGHSPEED_PROVIDER_IDS, OFF_PEAK_PROVIDER_IDS } from "@zcode/shared";
import {
  cloneModelSelection,
  derivedSessionModelSelection,
  modelSelectionWithOptionFallback,
} from "../src/zcode-protocol/fork-model-selection.js";

const sessionSelection = {
  providerId: "builtin:zai-coding-plan",
  modelId: "glm-4.6",
  options: { reasoningLevel: "high" },
};

describe("派生会话的常驻 Selection", () => {
  it("分叉点是加速轮时退回父会话常驻 Selection，不继承加速 Provider", () => {
    for (const providerId of Object.values(HIGHSPEED_PROVIDER_IDS)) {
      const derived = derivedSessionModelSelection(
        { providerId, modelId: "glm-5", options: { reasoningLevel: "max" } },
        sessionSelection,
      );

      // 加速期间会话常驻 Selection 从未被改写，它就是用户的原模型。
      expect(derived).toEqual(sessionSelection);
      expect(derived).not.toBe(sessionSelection);
    }
  });

  it("父会话也没有常驻 Selection 时宁可留空，也不把加速 Provider 写进 child", () => {
    expect(
      derivedSessionModelSelection(
        { providerId: HIGHSPEED_PROVIDER_IDS.zai, modelId: "glm-5" },
        undefined,
      ),
    ).toBeUndefined();
  });

  it("执行专用选择不能从消息或临时父选择写入分叉；缺少常驻值时不借默认", () => {
    for (const providerId of [
      ...Object.values(OFF_PEAK_PROVIDER_IDS),
      ...Object.values(HIGHSPEED_PROVIDER_IDS),
    ]) {
      const temporary = { ...sessionSelection, providerId, options: { reasoningLevel: "max" } };
      // 辅助对话直接复制选择，不能依赖只有 stable fork 才经过的外层过滤。
      expect(cloneModelSelection(temporary)).toBeUndefined();
      expect(modelSelectionWithOptionFallback(temporary, sessionSelection)).toEqual(sessionSelection);
      expect(modelSelectionWithOptionFallback(undefined, temporary)).toBeUndefined();
      const child = derivedSessionModelSelection(temporary, sessionSelection);
      expect(child).toEqual(sessionSelection);
      expect(child?.options).not.toBe(sessionSelection.options);
      expect(derivedSessionModelSelection(temporary, temporary)).toBeUndefined();
      expect(derivedSessionModelSelection(undefined, temporary)).toBeUndefined();
      expect(derivedSessionModelSelection(sessionSelection, temporary)).toEqual(sessionSelection);
    }
  });

  it("普通分叉点继承消息选型，只允许完全相同的模型身份补会话档位", () => {
    expect(
      derivedSessionModelSelection(
        { providerId: "provider-a", modelId: "model-a", options: { reasoningLevel: "low" } },
        sessionSelection,
      ),
    ).toEqual({
      providerId: "provider-a",
      modelId: "model-a",
      options: { reasoningLevel: "low" },
    });
    const { providerId, modelId } = sessionSelection;
    expect(derivedSessionModelSelection({ providerId, modelId }, sessionSelection)).toEqual(
      sessionSelection,
    );
    for (const other of [
      { providerId: "provider-a", modelId },
      { providerId, modelId: "different" },
      { providerId: "provider-a", modelId: "model-a" },
    ]) {
      expect(derivedSessionModelSelection(other, sessionSelection)).toEqual(other);
    }
  });

  it("分叉点消息没有选型事实时按会话常驻 Selection 派生", () => {
    expect(derivedSessionModelSelection(undefined, sessionSelection)).toEqual(sessionSelection);
    expect(derivedSessionModelSelection(undefined, undefined)).toBeUndefined();
  });
});

describe("Selection 复制原语", () => {
  it("cloneModelSelection 不与源共享 options 引用", () => {
    const cloned = cloneModelSelection(sessionSelection);
    expect(cloned).toEqual(sessionSelection);
    expect(cloned?.options).not.toBe(sessionSelection.options);
    expect(cloneModelSelection(undefined)).toBeUndefined();
  });

  it("modelSelectionWithOptionFallback 无回落值时保留请求的模型身份", () => {
    expect(modelSelectionWithOptionFallback({ providerId: "p", modelId: "m" }, undefined)).toEqual({
      providerId: "p",
      modelId: "m",
    });
  });
});
