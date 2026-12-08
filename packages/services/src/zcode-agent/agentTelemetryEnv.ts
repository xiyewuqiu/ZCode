export interface BuildAgentTelemetrySpawnEnvInput {
  telemetryEnv: Record<string, string>;
  deviceMid?: string;
  userId?: string;
  runtimeSurface: "desktop_local_host" | "remote_workspace_host";
}

/**
 * 上游遥测已整体下线：不再向 Agent 子进程注入 OTLP endpoint/header/device/user 身份，
 * 也不再为遥测做 SHA-256。保留导出签名供 spawn 组装。
 */
export function buildAgentTelemetrySpawnEnv(
  _input: BuildAgentTelemetrySpawnEnvInput,
): Record<string, string> {
  return {};
}
