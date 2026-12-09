import type { ServiceAuthorityMode } from "@zcode/shared";
import type {
  CuaHelperLifecycleManager,
  CuaPermissionState,
  CuaPermissionStatusQueryOptions,
  CuaProductMcpServerResolver,
  CuaProductMcpServerResolverContext,
  ICuaPermissionService,
} from "#src/cua-permission-broker/index.js";
import type { CuaPipSessionService } from "#src/cua-permission-broker/cuaPipSession.js";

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

export interface CuaLocalHelperHandle<
  THost extends CuaPermissionHostHandle = CuaPermissionHostHandle,
> {
  readonly host: CuaManagedHostProcess;
  readonly resolver: CuaLocalHelperResolver;
  readonly macPermissionHost?: THost;
}

export interface ManagedCuaLocalHelper<
  THelper extends CuaLocalHelperHandle<THost>,
  THost extends CuaPermissionHostHandle = NonNullable<THelper["macPermissionHost"]>,
> {
  helper: THelper;
  seedContext?: CuaProductMcpServerResolverContext;
}

export interface CuaLocalRuntimeHelpers<
  THelper extends CuaLocalHelperHandle<THost>,
  THost extends CuaPermissionHostHandle = NonNullable<THelper["macPermissionHost"]>,
> {
  shouldCreateDefaultCuaProductHelper(opts: {
    serviceAuthorityMode?: ServiceAuthorityMode;
    hasRemoteWorkspaceIdentity: boolean;
    hasInjectedResolver: boolean;
    hasBuiltInCuaPlugin: boolean;
  }): boolean;
  shouldUseCuaPermissionService(opts: { cuaEnabled: boolean }): boolean;
  shouldRetainDefaultCuaProductHelper(): boolean;
  runCuaScreenCaptureReadinessProbe(
    host: THost,
    screenRecording: CuaPermissionState,
    queryOptions?: CuaPermissionStatusQueryOptions,
  ): Promise<boolean>;
  resolveCuaScreenRecordingState(
    host: THost,
    reportedState: CuaPermissionState,
  ): Promise<CuaPermissionState>;
  createDefaultCuaProductHelper(options: {
    hasActiveTurn: () => boolean;
  }): THelper | undefined;
  createDynamicCuaProductMcpServerResolver(options: {
    isPluginEnabled: (context?: CuaProductMcpServerResolverContext) => boolean;
    getResolver: () => Promise<CuaProductMcpServerResolver | undefined>;
    isResolverCurrent: (resolver: CuaProductMcpServerResolver) => boolean;
  }): CuaProductMcpServerResolver;
}

export interface CuaLocalRuntimeDeps<
  THelper extends CuaLocalHelperHandle<THost>,
  THost extends CuaPermissionHostHandle = NonNullable<THelper["macPermissionHost"]>,
> {
  serviceAuthorityMode?: ServiceAuthorityMode;
  hasInjectedResolver: boolean;
  resolveHasActiveTurn: () => boolean;
  helpers: CuaLocalRuntimeHelpers<THelper, THost>;
}

/**
 * Node host Computer Use runtime assembly.
 *
 * Preconditions: `resolveHasActiveTurn` may be backed by a forward reference updated once the
 * agent service is instantiated, and is only read asynchronously during MCP server resolution.
 * Idempotency: `defaultCuaProductHelperLifecycle.dispose()` tears down any active helper host and
 * prevents resurrection after workspace disposal.
 */
export interface CuaLocalRuntime<
  THelper extends CuaLocalHelperHandle<THost>,
  THost extends CuaPermissionHostHandle = NonNullable<THelper["macPermissionHost"]>,
> {
  isCuaEnabledForContext(context?: CuaProductMcpServerResolverContext): boolean;
  defaultCuaProductHelperLifecycle: CuaHelperLifecycleManager<ManagedCuaLocalHelper<THelper, THost>>;
  cuaPipSessionService: CuaPipSessionService;
  cuaPermissionService: ICuaPermissionService;
  defaultCuaProductMcpServerResolver: CuaProductMcpServerResolver;
}
