import type {
  CuaPermissionState,
  CuaProductMcpServerResolver,
} from "#src/cua-permission-broker/index.js";

export interface CuaPermissionProbeReport {
  grant_owner: string | null;
  owner?: { display_name?: string | null } | null;
  accessibility: CuaPermissionState;
  accessibility_probe?: { ok?: boolean; classification?: string };
  screen_recording: CuaPermissionState;
}

export interface CuaPermissionHostHandle {
  readonly running: boolean;
  readonly socketPath?: string | null;
  queryPermissionStatus(): Promise<CuaPermissionProbeReport>;
}

export interface CuaManagedHostProcess {
  start(): Promise<unknown>;
  stop(): Promise<void>;
}

export interface CuaLocalHelperResolver extends CuaProductMcpServerResolver {
  restart(): Promise<void>;
  restartAfterPermissionGrant(onboardingSessionId?: string): Promise<void>;
}
