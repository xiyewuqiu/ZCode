import type { ModelConnectivityResult } from "@zcode/shared";
import type { SavePersonalModelDraftInput } from "@zcode/provider";
import type { RemoteModelListingResult } from "@zcode/services";
import { LoaderCircle } from "lucide-react";
import {
  getProviderFormApiKeyManagementUrl,
  type ProviderSettingsFormProvider,
} from "@/lib/providerSettingsFormTypes.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { ModelProviderNavItem } from "./constants.js";
import { InlineEditableProviderCard } from "./InlineEditableProviderCard.js";

function ModelProviderLoadingCard({ loadingLabel }: { loadingLabel: string }) {
  return (
    <div className="flex min-h-48 items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-surface/60 px-6 text-ui-base text-foreground-subtle">
      <LoaderCircle className="size-4 animate-spin" />
      <span>{loadingLabel}</span>
    </div>
  );
}

export function ModelProviderSectionDetail({
  selectedNavItem,
  loading,
  settingsRevision,
  onSave,
  onAddPersonalModel,
  onAddPersonalModels,
  onSavePersonalModelDraft,
  onSetPersonalModelEnabled,
  onDeletePersonalModel,
  onDelete,
  onReorderProviderModels,
  onTestModel,
  onFetchRemoteModels,
  onOpenApiKeyUrl,
}: {
  selectedNavItem: ModelProviderNavItem | null;
  loading: boolean;
  settingsRevision?: number;
  onSave: (config: ProviderSettingsFormProvider) => Promise<void>;
  onAddPersonalModel?: (
    providerId: string,
    modelId: string,
    config: ProviderSettingsFormProvider["models"][number]["personalConfig"],
    useRecommendedConfig?: boolean,
  ) => Promise<unknown>;
  /** 批量添加：从远程列表勾选多个模型时用它，避免每个模型各触发一次 Registry 重建。 */
  onAddPersonalModels?: (
    providerId: string,
    models: readonly { readonly modelId: string; readonly config: unknown }[],
  ) => Promise<unknown>;
  onSavePersonalModelDraft?: (input: SavePersonalModelDraftInput) => Promise<unknown>;
  onSetPersonalModelEnabled?: (
    providerId: string,
    modelId: string,
    enabled: boolean,
  ) => Promise<unknown>;
  onDeletePersonalModel?: (providerId: string, modelId: string) => Promise<unknown>;
  onDelete: (provider: ProviderSettingsFormProvider) => Promise<void>;
  onReorderProviderModels?: (providerId: string, modelIds: string[]) => Promise<void>;
  onTestModel: (providerId: string, modelId: string) => Promise<ModelConnectivityResult>;
  /** 拉取供应商远程模型列表；未提供时不渲染拉取入口。 */
  onFetchRemoteModels?: (providerId: string) => Promise<RemoteModelListingResult>;
  onOpenApiKeyUrl: (url: string) => void;
}) {
  const { intl } = useZCodeIntl();
  const loadingLabel = intl.formatMessage({ id: "common.loading" });

  if (!selectedNavItem) {
    return loading ? <ModelProviderLoadingCard loadingLabel={loadingLabel} /> : null;
  }

  const customProvider = selectedNavItem.provider;
  const customApiKeyUrl = customProvider.templateId
    ? getProviderFormApiKeyManagementUrl(customProvider)
    : undefined;

  return (
    <InlineEditableProviderCard
      provider={customProvider}
      onSave={onSave}
      onAddPersonalModel={onAddPersonalModel}
      onAddPersonalModels={onAddPersonalModels}
      onSavePersonalModelDraft={onSavePersonalModelDraft}
      onSetPersonalModelEnabled={onSetPersonalModelEnabled}
      onDeletePersonalModel={onDeletePersonalModel}
      settingsRevision={settingsRevision}
      onDelete={() => onDelete(customProvider)}
      onReorderModelIds={
        onReorderProviderModels
          ? (modelIds) => onReorderProviderModels(customProvider.providerId, modelIds)
          : undefined
      }
      onTestModel={onTestModel}
      {...(onFetchRemoteModels ? { onFetchRemoteModels } : {})}
      presetApiKeyUrl={customApiKeyUrl}
      readOnlyEndpoints={false}
      nameEditable
      onOpenPresetApiKey={
        customApiKeyUrl
          ? () => {
              onOpenApiKeyUrl(customApiKeyUrl);
            }
          : undefined
      }
    />
  );
}
