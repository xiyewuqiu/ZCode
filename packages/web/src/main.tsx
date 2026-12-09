import "core-js/stable/array/to-sorted";
import "core-js/stable/array/to-reversed";
import "core-js/stable/object/group-by";
import { createRoot } from "react-dom/client";
import type { ServerRemoteInfo } from "@zcode/shared";
import { connectViaWebSocket } from "@zcode/client";
import {
  AppErrorBoundary,
  Root,
  ZCodeIntlProvider,
  generateMobileDeviceFingerprint,
  setStreamClientId,
  type Theme,
} from "@zcode/ui";
import { createWebPlatform } from "#src/platform/index.js";
import "./styles.css";

const VALID_THEMES = new Set<Theme>(["light", "dark", "system", "zai-light", "zai-dark"]);

function resolveWebThemePreference(defaultTheme: Theme = "zai-dark"): Theme {
  const saved = localStorage.getItem("zcode-theme");
  if (saved && VALID_THEMES.has(saved as Theme)) {
    return saved as Theme;
  }
  return defaultTheme;
}

{
  const saved = resolveWebThemePreference();
  const resolved =
    saved === "system"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : saved === "dark" || saved === "zai-dark"
        ? "dark"
        : "light";
  const appliedTheme =
    saved === "system"
      ? resolved === "dark"
        ? "zai-dark"
        : "zai-light"
      : saved === "dark"
        ? "zai-dark"
        : saved === "light"
          ? "zai-light"
          : saved;
  document.documentElement.classList.toggle("dark", resolved === "dark");
  document.documentElement.classList.toggle("theme-zai-light", appliedTheme === "zai-light");
  document.documentElement.classList.toggle("theme-zai-dark", appliedTheme === "zai-dark");
}

const root = createRoot(document.getElementById("root")!);
setStreamClientId(generateMobileDeviceFingerprint());

interface WebBootstrapResult {
  wsUrl: string;
  initialWorkspaceAbsPath?: string;
  initialWorkspaceIdentity?: string;
}

function resolveDefaultWsOrigin(): string {
  return `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}`;
}

async function resolveWebBootstrap(): Promise<WebBootstrapResult> {
  const params = new URLSearchParams(window.location.search);
  const remoteId = params.get("remote");
  const wsUrl = remoteId
    ? `${resolveDefaultWsOrigin()}/ws/remote/${remoteId}`
    : `${resolveDefaultWsOrigin()}/ws`;

  if (remoteId) {
    return { wsUrl };
  }

  try {
    const response = await fetch("/api/server-info", { cache: "no-store" });
    if (!response.ok) {
      return { wsUrl };
    }
    const serverInfo = (await response.json()) as Partial<ServerRemoteInfo>;
    const workspace = Array.isArray(serverInfo.workspaces) ? serverInfo.workspaces[0] : undefined;
    return {
      wsUrl,
      ...(workspace?.path ? { initialWorkspaceAbsPath: workspace.path } : {}),
      ...(workspace?.workspaceIdentity
        ? { initialWorkspaceIdentity: workspace.workspaceIdentity }
        : {}),
    };
  } catch {
    return { wsUrl };
  }
}

function renderWebConnectionFailure(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  root.render(
    <div className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
      <div className="w-full max-w-md rounded-xl border border-border bg-surface p-6">
        <h1 className="text-base font-semibold">ZCode Web Connection Failed</h1>
        <p className="mt-2 break-words text-sm text-foreground-subtle">{message}</p>
        <button
          type="button"
          className="mt-4 rounded-md border border-border bg-background px-3 py-1.5 text-sm hover:bg-hover"
          onClick={() => window.location.reload()}
        >
          Reload
        </button>
      </div>
    </div>,
  );
}

async function bootstrapWebApp(): Promise<void> {
  try {
    const bootstrap = await resolveWebBootstrap();
    const services = await connectViaWebSocket(bootstrap.wsUrl, {
      onClose: () => {},
    });
    const platform = createWebPlatform();
    document.title = "ZCode";

    root.render(
      <AppErrorBoundary>
        <ZCodeIntlProvider
          settingService={services.settingService}
          broadcastService={services.broadcastService}
        >
          <Root
            services={services}
            platform={platform}
            initialWorkspaceAbsPath={bootstrap.initialWorkspaceAbsPath}
            initialWorkspaceIdentity={bootstrap.initialWorkspaceIdentity}
            preferDirectoryBrowser
            supportsEmbeddedBrowser={false}
            allowRemoteWorkspace={false}
          />
        </ZCodeIntlProvider>
      </AppErrorBoundary>,
    );
  } catch (error) {
    renderWebConnectionFailure(error);
  }
}

void bootstrapWebApp();
