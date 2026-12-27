import { useOptionalServices } from "./useServices.js";

/**
 * Onboarding 完成记录服务（本地持久化，后续上传服务器）。
 * 不支持的 host 或无 Provider 的纯渲染场景返回 null，不在 try 分支内调用 Hook。
 */
export function useOnboardingRecordService() {
  return useOptionalServices()?.onboardingRecordService ?? null;
}
