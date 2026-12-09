import { isZCodeCuaInternalFeatureEnabled } from "@zcode/shared";
import { resolveBrokerSocketPath } from "@zcode/zcode-cua/broker/socketPath";
import {
  CuaHelperLifecycleManager,
  callBrokerMethod,
  createCuaPipSessionService,
  isOfficialCuaPluginEnabledForWorkspace,
  type CuaPermissionRestartOptions,
  type CuaPermissionRestartResult,
  type CuaPermissionState,
  type CuaPermissionStatusQueryOptions,
  type CuaPermissionStatusResult,
  type CuaProductMcpServerResolverContext,
  type ICuaPermissionService,
} from "#src/cua-permission-broker/index.js";
import { getStableCuaPipeName } from "#src/cua-permission-broker/stableCuaTransport.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type {
  CuaLocalHelperHandle,
  CuaLocalRuntime,
  CuaLocalRuntimeDeps,
  ManagedCuaLocalHelper,
} from "./contract.js";
import type { CuaPermissionHostHandle } from "./cuaHelperTypes.js";

const STABLE_SOCKET_PROBE_TIMEOUT_MS = 300;
const STATUS_LAUNCH_POLL_ATTEMPTS = 50;
const STATUS_LAUNCH_POLL_INTERVAL_MS = 100;

async function probeStableCuaHelperSocket(): Promise<string | null> {
  const socketPath =
    process.platform === "win32" ? getStableCuaPipeName() : resolveBrokerSocketPath();
  try {
    const { createConnection } = await import("node:net");
    return await new Promise<string | null>((resolve) => {
      const socket = createConnection(socketPath);
      const finish = (value: string | null): void => {
        socket.destroy();
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), STABLE_SOCKET_PROBE_TIMEOUT_MS);
      socket.on("connect", () => {
        clearTimeout(timer);
        socket.write(`{"id":0,"method":"ping","params":{}}\n`);
        let buffer = "";
        socket.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          if (!buffer.includes("\n")) return;
          try {
            const newlineIndex = buffer.indexOf("\n");
            const reply = JSON.parse(buffer.slice(0, newlineIndex)) as { ok?: boolean };
            finish(reply.ok === true ? socketPath : null);
          } catch {
            finish(null);
          }
        });
      });
      socket.on("error", () => {
        clearTimeout(timer);
        finish(null);
      });
    });
  } catch {
    return null;
  }
}

export function createCuaLocalRuntime<
  THelper extends CuaLocalHelperHandle<THost>,
  THost extends CuaPermissionHostHandle = NonNullable<THelper["macPermissionHost"]>,
>(deps: CuaLocalRuntimeDeps<THelper, THost>): CuaLocalRuntime<THelper, THost> {
  const { helpers } = deps;

  const isCuaEnabledForContext = (context?: CuaProductMcpServerResolverContext): boolean =>
    isZCodeCuaInternalFeatureEnabled(process.env) ||
    isOfficialCuaPluginEnabledForWorkspace({
      env: process.env,
      workingDirectory: context?.workspacePath,
    });

  const defaultCuaProductHelperLifecycle =
    new CuaHelperLifecycleManager<ManagedCuaLocalHelper<THelper, THost>>(async (managed) => {
      await managed.helper.host.stop();
    });

  const createManagedDefaultCuaProductHelper = (
    context?: CuaProductMcpServerResolverContext,
  ): ManagedCuaLocalHelper<THelper, THost> | undefined => {
    const helper = helpers.createDefaultCuaProductHelper({
      hasActiveTurn: deps.resolveHasActiveTurn,
    });
    if (!helper) return undefined;
    return {
      helper,
      ...(context ? { seedContext: context } : {}),
    };
  };

  const getOrCreateDefaultCuaProductHelper = async (
    context?: CuaProductMcpServerResolverContext,
  ): Promise<THelper | undefined> => {
    const managed = await defaultCuaProductHelperLifecycle.acquire({
      isAdmitted: () =>
        helpers.shouldCreateDefaultCuaProductHelper({
          serviceAuthorityMode: deps.serviceAuthorityMode,
          hasRemoteWorkspaceIdentity: Boolean(context?.workspaceIdentity?.trim()),
          hasInjectedResolver: deps.hasInjectedResolver,
          hasBuiltInCuaPlugin: isCuaEnabledForContext(context),
        }),
      shouldRetainCurrent: helpers.shouldRetainDefaultCuaProductHelper,
      create: () => createManagedDefaultCuaProductHelper(context),
    });
    return managed?.helper;
  };

  const isDefaultCuaProductHelperCurrent = (helper: THelper): boolean =>
    defaultCuaProductHelperLifecycle.peek()?.helper === helper;

  const launchWindowsCuaHelperForStatus = async (): Promise<string | null> => {
    try {
      const managed = await getOrCreateDefaultCuaProductHelper(undefined);
      if (managed) void managed.host.start().catch(() => {});
    } catch {}
    for (let attempt = 0; attempt < STATUS_LAUNCH_POLL_ATTEMPTS; attempt += 1) {
      const ready = await probeStableCuaHelperSocket();
      if (ready) return ready;
      await new Promise((resolve) => setTimeout(resolve, STATUS_LAUNCH_POLL_INTERVAL_MS));
    }
    return null;
  };

  const cuaPipSessionService = createCuaPipSessionService({
    enabled: false,
    resolveCredentials: async () => {
      const stable = await probeStableCuaHelperSocket();
      return stable ? { socketPath: stable } : undefined;
    },
  });

  createServiceLogger("cua-pip-session").info(undefined, "[cua-pip-session] wiring resolved", {
    enabled: false,
    platform: process.platform,
    serviceAuthorityMode: deps.serviceAuthorityMode ?? null,
    lifecycleWired: deps.serviceAuthorityMode === "desktop-local",
  });

  const cuaPermissionService: ICuaPermissionService = {
    async getStatus(
      workspacePath: string,
      workspaceIdentity?: string,
      queryOptions?: CuaPermissionStatusQueryOptions,
    ): Promise<CuaPermissionStatusResult> {
      if (process.platform !== "win32") {
        return {
          available: false,
          reason: "CUA permissions are only available on Windows.",
        };
      }
      const context = workspacePath ? { workspacePath, workspaceIdentity } : undefined;
      if (
        !helpers.shouldUseCuaPermissionService({
          cuaEnabled: isCuaEnabledForContext(context),
        })
      ) {
        return {
          available: false,
          reason: "ZCode Computer Use is not enabled (plugin off or not product mode).",
        };
      }
      const peeked = defaultCuaProductHelperLifecycle.peek()?.helper;
      const helper = peeked && isDefaultCuaProductHelperCurrent(peeked) ? peeked : undefined;
      const host = helper?.macPermissionHost;
      if (!host || !host.running) {
        let stable = await probeStableCuaHelperSocket();
        if (!stable) {
          stable = await launchWindowsCuaHelperForStatus();
        }
        if (!stable) {
          return {
            available: false,
            reason:
              "ZCode Computer Use is not running; it will start automatically on first Computer Use use.",
            idle: true,
          } satisfies { available: false; reason: string; idle: true };
        }
        try {
          const report = await callBrokerMethod<{
            grant_owner: string;
            owner?: { display_name?: string };
            accessibility: CuaPermissionState;
            accessibility_probe_ok?: boolean;
            screen_recording: CuaPermissionState;
          }>({
            socketPath: stable,
            method: "permission_status",
            timeoutMs: 3000,
          });
          return {
            grantOwner: report.grant_owner,
            grantOwnerDisplayName: report.owner?.display_name ?? report.grant_owner,
            accessibility: report.accessibility,
            accessibilityProbeOk: report.accessibility_probe_ok === true,
            screenRecording: report.screen_recording,
            screenCaptureProbeOk: false,
          };
        } catch {
          return {
            available: false,
            reason: "ZCode Computer Use is starting up; retry in a moment.",
            idle: true,
          } satisfies { available: false; reason: string; idle: true };
        }
      }
      try {
        const report = await host.queryPermissionStatus();
        if (!helper || !isDefaultCuaProductHelperCurrent(helper)) {
          return {
            available: false,
            reason: "ZCode Computer Use lifecycle is disposed.",
          };
        }
        const screenRecording = await helpers.resolveCuaScreenRecordingState(
          host,
          report.screen_recording,
        );
        if (!isDefaultCuaProductHelperCurrent(helper)) {
          return {
            available: false,
            reason: "ZCode Computer Use lifecycle is disposed.",
          };
        }
        const screenCaptureProbeOk = await helpers.runCuaScreenCaptureReadinessProbe(
          host,
          screenRecording,
          queryOptions,
        );
        if (!isDefaultCuaProductHelperCurrent(helper)) {
          return {
            available: false,
            reason: "ZCode Computer Use lifecycle is disposed.",
          };
        }
        const reportedOwnerDisplayName =
          typeof report.owner?.display_name === "string" ? report.owner.display_name : undefined;
        return {
          grantOwner: report.grant_owner,
          grantOwnerDisplayName: reportedOwnerDisplayName ?? report.grant_owner,
          accessibility: report.accessibility,
          accessibilityProbeOk:
            report.accessibility_probe?.ok === true &&
            report.accessibility_probe?.classification === "functional",
          screenRecording,
          screenCaptureProbeOk,
        };
      } catch (error) {
        return {
          available: false,
          reason: `Could not read Computer Use Helper permission status: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
      }
    },
    async restartHelper(
      _workspacePath: string,
      _workspaceIdentity?: string,
      _restartOptions?: CuaPermissionRestartOptions,
    ): Promise<CuaPermissionRestartResult> {
      return {
        ok: false,
        reason: "Helper restart is only required on macOS.",
      };
    },
  };

  const defaultCuaProductMcpServerResolver = helpers.createDynamicCuaProductMcpServerResolver({
    isPluginEnabled: (context) => isCuaEnabledForContext(context),
    getResolver: async () => {
      const helper = defaultCuaProductHelperLifecycle.peek()?.helper;
      return helper && isDefaultCuaProductHelperCurrent(helper) ? helper.resolver : undefined;
    },
    isResolverCurrent: (resolver) =>
      defaultCuaProductHelperLifecycle.peek()?.helper.resolver === resolver,
  });

  return {
    isCuaEnabledForContext,
    defaultCuaProductHelperLifecycle,
    cuaPipSessionService,
    cuaPermissionService,
    defaultCuaProductMcpServerResolver,
  };
}
