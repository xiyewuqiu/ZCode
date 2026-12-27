// 会话派生（stable fork / 编辑前分叉 / 辅助对话）的常驻 Selection 推导。
import type { ModelSelection } from "@zcode/contracts";
import { isExecutionOnlyProvider, sameModelIdentity } from "../app/provider-registry-selection.js";

/** 复制可常驻的模型选择和选项，不把执行专用 Provider 复制到新会话。 */
export function cloneModelSelection(
  selection: ModelSelection | undefined,
): ModelSelection | undefined {
  if (!selection || isExecutionOnlyProvider(selection.providerId)) return undefined;
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(selection.options ? { options: { ...selection.options } } : {}),
  };
}

/** 优先使用消息选型；只有供应商和模型都相同才从备选补齐思考等级。 */
export function modelSelectionWithOptionFallback(
  selection: ModelSelection | undefined,
  fallback: ModelSelection | undefined,
): ModelSelection | undefined {
  if (!selection || isExecutionOnlyProvider(selection.providerId)) return cloneModelSelection(fallback);
  // 同名模型跨供应商时档位表也可能不同，保留缺省值供选型校验处理。
  const reasoningLevel = selection.options?.reasoningLevel ??
    (fallback && sameModelIdentity(selection, fallback) ? fallback.options?.reasoningLevel : undefined);
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(reasoningLevel !== undefined ? { options: { reasoningLevel } } : {}),
  };
}

/**
 * 修复原因：加速轮消息记录的执行专用模型依赖该轮授权，直接继承会让派生会话首次发送缺少凭据。
 * 跳过执行专用选型，回退到父会话可常驻的选择；父会话本身也可能处于临时执行模式。
 */
export function derivedSessionModelSelection(
  messageSelection: ModelSelection | undefined,
  sessionSelection: ModelSelection | undefined,
): ModelSelection | undefined {
  return modelSelectionWithOptionFallback(messageSelection, sessionSelection);
}
