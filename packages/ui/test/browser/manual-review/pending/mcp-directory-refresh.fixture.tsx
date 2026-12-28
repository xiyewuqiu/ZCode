import { act, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { IMcpSyncService, IServiceAccessor } from "@zcode/services";
import { buildRemoteWorkspaceIdentity, type IPlatformService } from "@zcode/shared";
import { ConfirmDialogHost } from "@/ConfirmDialog.js";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { PlatformProvider } from "@/hooks/usePlatform.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { McpSettingsSection } from "@/settings/McpSettingsSection.js";
import { useMcpStore } from "@/store/mcpStore.js";
import { usePluginManagementStore } from "@/store/pluginManagementStore.js";
import "@/styles.css";

const path = "/fixture/project";
const identity = (container: string) => buildRemoteWorkspaceIdentity(path, { kind: "docker", container });
const requests: { service: string; kind: string; params: unknown }[] = [];
const responses = new Map<number, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();

// 仅替代 Host IO，读取、合并、状态队列、工作区审核和对话框仍走生产入口。
function createServices(service: string) {
  function request<T>(kind: string, params: unknown): Promise<T> {
    const index = requests.push({ service, kind, params }) - 1;
    return new Promise<T>((resolve, reject) => {
      responses.set(index, { resolve: (result) => resolve(result as T), reject });
    });
  }
  type Method = "loadMcpFromUserDirectory" | "listWorkspaceMcpServerStatuses" | "setWorkspaceMcpTrust";
  type Result<K extends Method> = Awaited<ReturnType<NonNullable<IMcpSyncService[K]>>>;
  const mcpSyncService: Pick<IMcpSyncService, Method> = {
    loadMcpFromUserDirectory: (params) => request<Result<"loadMcpFromUserDirectory">>("load", params),
    listWorkspaceMcpServerStatuses: (params) => request<Result<"listWorkspaceMcpServerStatuses">>("list", params),
    setWorkspaceMcpTrust: (params) => request<Result<"setWorkspaceMcpTrust">>("trust", params),
  };
  return { mcpSyncService } as unknown as IServiceAccessor;
}
const services = { A: createServices("A"), B: createServices("B"), replacement: createServices("replacement") };
usePluginManagementStore.setState({ initialize: async () => undefined });

function Fixture() {
  const [target, setTarget] = useState<keyof typeof services | null>("A");
  useLayoutEffect(() => {
    Object.assign(window, {
      directory: {
        requests,
        async select(next: typeof target) {
          await act(async () => setTarget(next));
        },
        async joinRead() {
          await act(async () => { void useMcpStore.getState().loadMcpFromUserDirectory(); });
        },
        async respond(index: number, result: unknown, error?: string) {
          const response = responses.get(index);
          if (!response) throw new Error(`No pending response ${index}`);
          responses.delete(index);
          await act(async () => {
            if (error) response.reject(new Error(error));
            else response.resolve(result);
          });
        },
        async focus() {
          await act(async () => { window.dispatchEvent(new Event("focus")); });
        },
        projection() {
          const store = useMcpStore.getState();
          return {
            names: store.servers.map((server) => server.name),
            snapshots: Object.keys(store.statusSnapshots),
            service: Object.keys(services).find((key) =>
              services[key as keyof typeof services].mcpSyncService === store.currentDirectoryService),
          };
        },
      },
    });
  }, []);
  // A → B → A 复用完全相同的服务对象；replacement 只换服务，不换路径、身份或父 Scope。
  const workspaceIdentity = identity(target === "B" ? "fixture-b" : "fixture-a");
  return (
    <main className="min-h-dvh bg-background p-4 text-foreground">
      {target && (
        <McpSettingsSection
          workspacePath={path}
          workspaceIdentity={workspaceIdentity}
          unscopedServices={services[target]}
          scopeFilter="workspace"
          parentScopeKey={workspaceIdentity}
          workspaceTabs={[]}
          searchQuery=""
        />
      )}
      <ConfirmDialogHost />
    </main>
  );
}

const compact = new URLSearchParams(location.search).has("compact");
document.documentElement.className = compact ? "light theme-zai-light" : "dark theme-zai-dark";
createRoot(document.getElementById("root")!).render(
  <ServiceProvider services={services.A}>
    <PlatformProvider platform={{} as IPlatformService}>
      <ZCodeIntlProvider initialLocale={compact ? "zh-CN" : "en-US"}>
        <TooltipProvider><Fixture /></TooltipProvider>
      </ZCodeIntlProvider>
    </PlatformProvider>
  </ServiceProvider>,
);
