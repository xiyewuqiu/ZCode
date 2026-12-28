import { getZCodeCopy } from "@zcode/i18n";
import type { CommandCenterApp, CommandCenterModelOption } from "./command-center/types.js";

export function loginRequiredResponse(locale?: string): string {
  const copy = getZCodeCopy(locale).tui.loginRequired;
  return [copy.message, copy.help].join("\n");
}

// 修复原因（2026-12-29）：登录提示与提交前检查重复判断可选性。只读取 Registry 已判定的
// disabledReason，复用各自当次拿到的模型列表，不缓存也不额外查询。
export function hasSelectableTuiModel(models: readonly CommandCenterModelOption[]): boolean {
  return models.some((model) => !model.disabledReason);
}

export function createTuiModelAvailabilityChecker(
  getApp: () => Promise<CommandCenterApp>,
): () => Promise<boolean> {
  return async () => {
    const app = await getApp();
    return hasSelectableTuiModel((await app.listModels?.()) ?? []);
  };
}
