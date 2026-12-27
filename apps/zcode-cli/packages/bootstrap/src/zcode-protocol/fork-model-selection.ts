// 会话派生（stable fork / 编辑前分叉 / 辅助对话）的常驻 Selection 推导。
// 从 v4-bridge 抽出：这些函数是纯选型推导，与网关接线无关，需要独立回归测试。
import type { ModelSelection } from "@zcode/contracts";
import { isExecutionOnlyProvider, sameModelIdentity } from "../app/provider-registry-selection.js";

export function cloneModelSelection(
  selection: ModelSelection | undefined,
): ModelSelection | undefined {
  // 辅助对话直接走复制入口，不一定经过分叉点推导。执行专用选择不能脱离原轮凭据常驻。
  if (!selection || isExecutionOnlyProvider(selection.providerId)) return undefined;
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(selection.options ? { options: { ...selection.options } } : {}),
  };
}

export function modelSelectionWithOptionFallback(
  selection: ModelSelection | undefined,
  fallback: ModelSelection | undefined,
): ModelSelection | undefined {
  if (!selection) return fallback && cloneModelSelection(fallback);
  // 旧消息可能只有身份。不同供应商的同名模型也有独立的档位表，跨身份挪用父会话
  // 档位会生成从未选择过的组合；保留稀疏意图，由既有选型校验提示补选。
  const reasoningLevel = selection.options?.reasoningLevel ??
    (fallback && sameModelIdentity(selection, fallback) ? fallback.options?.reasoningLevel : undefined);
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(reasoningLevel !== undefined ? { options: { reasoningLevel } } : {}),
  };
}

/**
 * 派生会话的初始常驻 Selection：优先继承分叉点消息上的选型，加速卡选型必须跳过。
 *
 * Bug 根因：加速轮的 user/assistant 消息按 highspeed-card-spec §5 记录本轮真实执行模型
 * `account:*-highspeed-card`，那是 `selectionScope=execution` 的单轮事实，只有与同一轮
 * requestAuth 成对才有效（加速轮从不改写会话常驻 Selection）。派生会话直接继承这条消息选型，
 * 子会话就常驻在一个无凭据、模型列表里也不存在的加速 Provider 上：用户看到「加速中的会话
 * 分叉后原模型没带过来」，子会话首次发送还会以 ModelRequestAuthMissing 失败。跳过加速选型后
 * 退回父会话常驻 Selection——加速期间它正是用户的原模型（与 §3 规则 13 同一口径）。
 */
export function derivedSessionModelSelection(
  messageSelection: ModelSelection | undefined,
  sessionSelection: ModelSelection | undefined,
): ModelSelection | undefined {
  // 闲时后台工作会暂时占用父会话的内存选择，不能只过滤消息再把同一临时值从回退口写回。
  // 此处看不到原普通选择时保持未绑定，不能借另一会话或环境默认值。
  return modelSelectionWithOptionFallback(
    messageSelection && !isExecutionOnlyProvider(messageSelection.providerId)
      ? messageSelection
      : undefined,
    sessionSelection && !isExecutionOnlyProvider(sessionSelection.providerId)
      ? sessionSelection
      : undefined,
  );
}
