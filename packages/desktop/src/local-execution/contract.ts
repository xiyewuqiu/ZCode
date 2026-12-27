import type { hostInitLocalMessageSchema } from "@zcode/shared";

/** Desktop 内部 fork 角色，不是 renderer 或 InitLocal 可指定的权限。 */
export const executionRootArg = "--zcode-execution-root";
export const executionSurfaceArg = "--zcode-execution-surface";
/** 仅物理执行根的后台 resident bridge 使用；窗口 routeId 均为 Main 生成的 UUID。 */
export const executionBackgroundRoute = "execution-background";

export type LocalExecutionInit = Pick<ReturnType<typeof hostInitLocalMessageSchema.parse>,
  "type" | "deviceMid" | "agentSpawnFallbackCwd" | "locale" | "replyLanguage" |
  "zcodeBuiltinProviderConfigFilePath" | "runtimeProcessEnvPatch"
>;

/** 按字段构造，禁止 spread 整份窗口输入把 backend、预热或远端资源送给执行根。 */
export function localExecutionInit(input: LocalExecutionInit): LocalExecutionInit {
  const { type, deviceMid, agentSpawnFallbackCwd, locale, replyLanguage,
    zcodeBuiltinProviderConfigFilePath, runtimeProcessEnvPatch } = input;
  return { type, deviceMid, agentSpawnFallbackCwd, locale, replyLanguage,
    zcodeBuiltinProviderConfigFilePath, runtimeProcessEnvPatch };
}
