import { act, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor, RemoteModelListingResult } from "@zcode/services";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import type { ProviderSettingsFormProvider } from "@/lib/providerSettingsFormTypes.js";
import { InlineEditableProviderCard } from "@/settings/model-provider-section/InlineEditableProviderCard.js";
import { ProviderDetailFeedbackBoundary } from "@/settings/model-provider-section/ProviderDetailFeedback.js";
import "@/styles.css";

// 仅在 Host 边界暂停应答。取消、勾选、成员判定和 providerId key 全部由真实卡片处理。
const requests: { kind: string; providerId: string; ids: readonly string[] }[] = [];
const responses = new Map<number, (error?: string, ids?: string[]) => void>();
function request(kind: string, providerId: string, ids: readonly string[] = []) {
  const index = requests.push({ kind, providerId, ids }) - 1;
  return new Promise<RemoteModelListingResult>((resolve, reject) => {
    responses.set(index, (error, models = []) => {
      if (error && kind !== "discover") return reject(new Error(error));
      resolve(error ? { success: false, error: { message: error } } : {
        success: true,
        endpoint: `https://example.invalid/${providerId}/${index}/models`,
        models: models.map((modelId) => ({ modelId })),
      });
    });
  });
}

const config = {
  properties: {
    contextWindow: 8192,
    inputFormat: {
      supportsText: true, supportsImage: false, supportsVideo: false,
      supportsAudio: false, supportsPdf: false,
    },
    outputFormat: { supportsText: true },
  },
};
const services = {
  providerSettingsService: {
    resolveModelConfig: async () => ({ inheritedConfig: config, issues: [], revision: 1 }),
  },
} as unknown as IServiceAccessor;

function DiscoveryCard() {
  const [providerId, setProviderId] = useState("A");
  const [available, setAvailable] = useState(true);
  const [models, setModels] = useState<ProviderSettingsFormProvider["models"]>([]);
  useLayoutEffect(() => {
    Object.assign(window, {
      rmd: {
        requests,
        async release(index: number, error?: string, ids?: string[]) {
          const respond = responses.get(index);
          if (!respond) throw new Error(`No pending response ${index}`);
          responses.delete(index);
          // 即使旧回包应该什么都不做，也等 React 处理完该次应答再断言，而非等固定毫秒数。
          await act(async () => respond(error, ids));
        },
        async publish(ids: string[]) {
          await act(async () => setModels(ids.map((modelId): ProviderSettingsFormProvider["models"][number] => ({
            kind: "candidate", modelId, builtin: false, personalConfig: {}, config,
            hasPersonalConfig: true, executable: true, selectable: true,
          }))));
        },
      },
    });
  }, []);
  return (
    <main className="min-h-dvh bg-background p-4 text-foreground" data-provider={providerId}>
      <button type="button" data-testid="switch-card" onClick={() => {
        setProviderId(providerId === "A" ? "B" : "A");
        setModels([]);
      }}>Switch provider</button>
      <button type="button" data-testid="toggle-entry" onClick={() => setAvailable(!available)}>
        Toggle discovery
      </button>
      <ProviderDetailFeedbackBoundary>
        <InlineEditableProviderCard
          provider={{
            providerId, providerName: providerId, enabled: true, executable: true,
            hasPersonalConfig: true, personalConfig: {}, config: { group: "standard-personal" }, models,
          }}
          onSave={async () => { throw new Error("Unexpected provider mutation"); }}
          onFetchRemoteModels={available ? (id) => request("discover", id) : undefined}
          onAddPersonalModels={(id, entries) => request("batch", id, entries.map((entry) => entry.modelId))}
          onAddPersonalModel={(id, modelId) => request("single", id, [modelId])}
        />
      </ProviderDetailFeedbackBoundary>
    </main>
  );
}

const compact = new URLSearchParams(location.search).has("compact");
document.documentElement.className = compact ? "light theme-zai-light" : "dark theme-zai-dark";
createRoot(document.getElementById("root")!).render(
  <ServiceProvider services={services}>
    <TooltipProvider>
      <ZCodeIntlProvider initialLocale={compact ? "zh-CN" : "en-US"}>
        <DiscoveryCard />
      </ZCodeIntlProvider>
    </TooltipProvider>
  </ServiceProvider>,
);
