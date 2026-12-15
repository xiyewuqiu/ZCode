import { useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  IMcpSyncService,
  IPluginSyncService,
  IServiceAccessor,
  ISkillSyncService,
  IUserConfigSyncService,
} from "@zcode/services";
import type {
  IPlatformService,
  UserConfigSyncCategory,
  UserConfigSyncPayloadMap,
} from "@zcode/shared";
import { DataSyncDialogProvider, useDataSyncEntry } from "@/data-sync/index.js";
import { PlatformProvider } from "@/hooks/usePlatform.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { TabStoreProvider } from "@/store/TabStoreProvider.js";
import { registerSourceSettingsServices } from "@/store/sourceSettingsServiceStore.js";
import "@/styles.css";

const params = new URLSearchParams(location.search);
// 依据：ZCodeIntlProvider 的 initialLocale 已收窄为 Locale 字面量联合，URL 参数是 string，
// 用一个受支持的取值兜底，缺省仍落到 zh-CN。
const locale = params.get("locale") === "en-US" ? "en-US" : "zh-CN";
localStorage.setItem("zcode-locale-preference", locale);
document.documentElement.className =
  params.get("theme") === "dark" ? "theme-zai-dark dark" : "theme-zai-light";
const sibling = params.get("scenario") === "sibling";
const sourceServerId = "00000000-0000-4000-8000-000000000018";
const events: string[] = [];
let releaseImport: (() => void) | undefined;
let imported = false;
const listeners = new Set<() => void>();
let online = true;
const item = {
  key: sibling ? "minimize-plugin@inline" : "minimize-skill",
  name: "minimize-skill",
  description: "E2E_MINIMIZE",
  enabled: true,
};
// 以下替身按真实服务接口实现：RemoteSyncWriteAccessResult 已把 path 变成必填，
// 各分类的 export 载荷也早已换成带 archive/sourceHomeDir 的结构（IPC 只认这个形状）。
// 这里只保留弹窗真正读取的字段，行为（列表、写入预检、导入时序）与旧替身一致。
const emptySkill: ISkillSyncService = {
  listSyncItems: async () => ({ items: [], homeDir: "/home/dev" }),
  getSyncContentHashes: async () => ({ hashes: {} }),
  checkSyncWriteAccess: async () => ({ ok: true, path: "/home/dev/skills" }),
  exportSyncItems: async () => ({
    archive: new Uint8Array(),
    sourceHomeDir: "/home/dev",
    items: [],
  }),
  importSyncItems: async () => ({ results: [] }),
};
const emptyPlugin: IPluginSyncService = {
  listSyncItems: async () => ({ items: [], homeDir: "/home/dev" }),
  getSyncContentHashes: async () => ({ hashes: {} }),
  checkSyncWriteAccess: async () => ({ ok: true, path: "/home/dev/plugins" }),
  exportSyncItems: async () => ({
    archive: new Uint8Array(),
    sourceHomeDir: "/home/dev",
    items: [],
  }),
  importSyncItems: async () => ({ results: [] }),
  exportMarketplaceSourceArchive: async ({ marketplaceId, pluginNames }) => ({
    archive: new Uint8Array(),
    archiveBytes: 0,
    marketplaceId,
    pluginNames,
  }),
  inspectMarketplaceSourceMirror: async () => ({ blocked: {} }),
  importMarketplaceSourceArchive: async ({ archive: _archive, overwrite: _overwrite }) => ({
    marketplaceId: "",
    path: "",
    status: "skipped",
  }),
};
const emptyMcp: IMcpSyncService = {
  listSyncItems: async () => ({ items: [], homeDir: "/home/dev" }),
  getSyncContentHashes: async () => ({ hashes: {} }),
  checkSyncWriteAccess: async () => ({ ok: true, path: "/home/dev/mcp" }),
  exportSyncItems: async () => ({ sourceHomeDir: "/home/dev", items: [] }),
  importSyncItems: async () => ({ results: [] }),
  loadMcpFromUserDirectory: async () => ({ servers: [] }),
  listWorkspaceMcpServerStatuses: async () => ({ statuses: {} }),
  saveMcpToUserDirectory: async () => {},
  listMcpServerTemplates: async () => [],
};
const skillService = (target: boolean): ISkillSyncService => ({
  listSyncItems: async () => ({ items: target && !imported ? [] : [item], homeDir: "/home/dev" }),
  getSyncContentHashes: async () => ({ hashes: { [item.key]: "same" } }),
  checkSyncWriteAccess: async () => ({ ok: true, path: "/home/dev/skills" }),
  exportSyncItems: async () => ({
    archive: new Uint8Array(),
    sourceHomeDir: "/home/dev",
    // SkillDataSyncPayload 的条目按目录同步，必须带 directoryName。
    items: [{ key: item.key, name: item.name, directoryName: item.name, enabled: item.enabled }],
  }),
  importSyncItems: async () => {
    events.push("import-start");
    await new Promise<void>((resolve) => {
      releaseImport = resolve;
    });
    imported = true;
    events.push("import-finish");
    return { results: [{ key: item.key, status: "created" }] };
  },
});
const pluginService = (target: boolean): IPluginSyncService => ({
  ...emptyPlugin,
  listSyncItems: async () => ({ items: target && !imported ? [] : [item], homeDir: "/home/dev" }),
  getSyncContentHashes: async () => ({ hashes: { [item.key]: "same" } }),
  exportSyncItems: async () => ({
    archive: new Uint8Array(),
    sourceHomeDir: "/home/dev",
    // PluginDataSyncPayload 的条目需要 inline 插件的完整身份，导入侧才不会把它当成 marketplace 项。
    items: [
      {
        key: item.key,
        pluginId: "minimize-plugin",
        directoryName: "minimize-plugin",
        enabled: item.enabled,
        options: {},
      },
    ],
  }),
  importSyncItems: async () => {
    events.push("import-start");
    await new Promise<void>((resolve) => {
      releaseImport = resolve;
    });
    imported = true;
    events.push("import-finish");
    return { results: [{ key: item.key, status: "created" }] };
  },
});
// 回放一个分类失败、另一个仍在导入的时序，释放导入前不依赖计时器。
const subagentItems = ["Explore", "general-purpose"].map((name) => ({
  key: `built-in:built-in:${name.toLowerCase()}`,
  name,
  enabled: true,
  builtInModelOverride: { modelId: "example-model", reasoningLevel: "high" },
}));
// 各分类的空导出载荷；按 category 索引直接得到 UserConfigSyncPayloadMap[C]，
// 不需要泛型断言——分支形状本来就由协议定义。
const emptyUserConfigPayloads: UserConfigSyncPayloadMap = {
  subagents: { sourceHomeDir: "/home/dev", items: [], builtInModelOverrides: [] },
  commands: { sourceHomeDir: "/home/dev", items: [] },
  hooks: { sourceHomeDir: "/home/dev", rootEnabled: false, items: [] },
};
const userConfigService = (target: boolean): IUserConfigSyncService => ({
  listSyncItems: async ({ category }: { category: UserConfigSyncCategory }) => ({
    items: sibling && category === "subagents" && !target ? subagentItems : [],
    homeDir: "/home/dev",
  }),
  getSyncContentHashes: async () => ({ hashes: {} }),
  checkSyncWriteAccess: async () => ({ ok: true, path: "/home/dev/subagents" }),
  exportSyncItems: async ({ category }) => emptyUserConfigPayloads[category],
  importSyncItems: async ({ items }) => ({
    results: items.map(({ key }) => ({
      key,
      status: "failed",
      error: "subagent is missing from the sync payload",
    })),
  }),
});
const services = {
  // sibling 场景里插件分类承担在途导入，所以两处各自用对应分类的替身，导出载荷才与分类匹配。
  skillSyncService: sibling ? emptySkill : skillService(false),
  mcpSyncService: emptyMcp,
  pluginSyncService: sibling ? pluginService(false) : emptyPlugin,
  userConfigSyncService: userConfigService(false),
  systemService: { info: async () => ({ homedir: "/home/dev" }) },
  pluginManagementService: {
    getPluginsOverview: async () => ({
      marketplaces: [],
      installedPlugins: [],
      availablePlugins: [],
    }),
    listPlugins: async () => ({ plugins: [] }),
  },
  sourceServerManagementService: {
    getSnapshot: async () => ({
      servers: [{ sourceServerId, displayName: "E2E Sync Device", installState: "installed" }],
      profiles: [
        {
          sourceServerId,
          profileId: "profile",
          target: { kind: "ssh", host: "example.com", username: "dev", port: 22 },
        },
      ],
      states: [{ profileId: "profile", state: online ? "online" : "offline" }],
    }),
    onDidChangeState: (listener: () => void) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
  },
  deviceSyncStateService: {
    recordDeviceSyncResult: async ({ result }: { result: string }) => {
      events.push(`result:${result}`);
    },
  },
} as unknown as IServiceAccessor;
registerSourceSettingsServices({
  sourceServerId,
  attachmentId: "e2e",
  services: {
    ...services,
    skillSyncService: sibling ? emptySkill : skillService(true),
    pluginSyncService: sibling ? pluginService(true) : emptyPlugin,
    userConfigSyncService: userConfigService(true),
  } as IServiceAccessor,
  dispose() {},
});
const web = params.get("platform") === "web";
const platform = (
  web
    ? {}
    : {
        requestSourceSettingsAttachment: async () => ({ attachmentId: "e2e" }),
      }
) as IPlatformService;

// 控制在途导入的完成点，避免用延时碰运气；浏览器运行真实 Provider、弹窗与推送 hook。
Object.assign(window, {
  syncFixture: {
    events,
    finish: () => releaseImport?.(),
    disconnect: () => {
      online = false;
      listeners.forEach((listener) => listener());
    },
  },
});
function Entry() {
  const entry = useDataSyncEntry({
    onPushFinished: () => {
      events.push("entry-refresh");
    },
  });
  return (
    <button
      data-testid="fixture-open"
      disabled={!entry.available}
      onClick={() => entry.open({ sourceServerId, category: "skills" })}
    >
      Open sync
    </button>
  );
}
function Fixture() {
  const [settings, setSettings] = useState(true);
  return (
    <main className="min-h-screen bg-background p-8 text-foreground">
      <button data-testid="fixture-navigate" onClick={() => setSettings((value) => !value)}>
        Switch page
      </button>
      {settings ? <Entry /> : <h1 data-testid="fixture-other-page">Workspace</h1>}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <ZCodeIntlProvider initialLocale={locale}>
    <ServiceProvider services={services}>
      <PlatformProvider platform={platform}>
        <TabStoreProvider>
          {web ? (
            <Fixture />
          ) : (
            <DataSyncDialogProvider>
              <Fixture />
            </DataSyncDialogProvider>
          )}
        </TabStoreProvider>
      </PlatformProvider>
    </ServiceProvider>
  </ZCodeIntlProvider>,
);
