/**
 * 独立的「上下文与增强」设置页主体。
 *
 * 将工作区代码索引状态仪表盘、提示词增强专用模型、语义向量检索引擎（Embedding）、
 * Cross-Encoder 交叉精排（/v1/rerank）及 .zcodeignore 忽略规则聚拢在同一清晰页内，
 * 从原“模型设置”大锅饭中彻底解耦。
 */
import { useState } from "react";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { WorkspaceFileSearchSection } from "@/settings/WorkspaceFileSearchSection.js";
import { ContextEmbeddingCard, ContextRerankCard } from "./ContextEndpointCard.js";
import { ContextIndexStatusCard } from "./ContextIndexStatusCard.js";
import { PromptEnhancerCard } from "./PromptEnhancerCard.js";
import type { ContextEngineSettingsSectionProps } from "./contract.js";

export function ContextEngineSettingsSection({
  workspacePath,
  workspaceIdentity,
}: ContextEngineSettingsSectionProps) {
  const { intl } = useZCodeIntl();
  const { modelSelectionService, credentialService, contextService } = useServices();
  const {
    settings: sharedSettings,
    loading: sharedSettingsLoading,
    update: updateSharedSettings,
  } = useSettings();
  const [embeddingDraftUrl, setEmbeddingDraftUrl] = useState<string | undefined>(undefined);
  const settingsUnavailable = sharedSettingsLoading && sharedSettings === null;

  return (
    <div className="space-y-6">
      <p className="text-ui-base leading-6 text-foreground-subtle">
        {intl.formatMessage({ id: "settings.contextEngine.description" })}
      </p>

      <ContextIndexStatusCard
        workspacePath={workspacePath}
        contextService={contextService}
      />

      <section className="space-y-3">
        <h3 className="text-ui-sm font-semibold uppercase tracking-wide text-foreground-subtle">
          {intl.formatMessage({ id: "settings.contextEngine.section.enhancer" })}
        </h3>
        <PromptEnhancerCard
          modelSelectionService={modelSelectionService}
          value={sharedSettings?.promptEnhancerModelSelection}
          onChange={(selection) =>
            updateSharedSettings({ promptEnhancerModelSelection: selection })
          }
          disabled={settingsUnavailable}
        />
      </section>

      <section className="space-y-3">
        <h3 className="text-ui-sm font-semibold uppercase tracking-wide text-foreground-subtle">
          {intl.formatMessage({ id: "settings.contextEngine.section.retrieval" })}
        </h3>
        <div className="space-y-4">
          <ContextEmbeddingCard
            value={sharedSettings?.contextEmbedding}
            credentialService={credentialService}
            contextService={contextService}
            onSaveSettings={(contextEmbedding) => updateSharedSettings({ contextEmbedding })}
            onDraftBaseUrlChange={setEmbeddingDraftUrl}
            disabled={settingsUnavailable}
          />
          <ContextRerankCard
            value={sharedSettings?.contextRerank}
            embeddingSettings={sharedSettings?.contextEmbedding}
            embeddingDraftUrl={embeddingDraftUrl}
            credentialService={credentialService}
            contextService={contextService}
            onSaveSettings={(contextRerank) => updateSharedSettings({ contextRerank })}
            disabled={settingsUnavailable}
          />
        </div>
      </section>

      {workspacePath ? (
        <section className="space-y-3">
          <h3 className="text-ui-sm font-semibold uppercase tracking-wide text-foreground-subtle">
            {intl.formatMessage({ id: "settings.contextEngine.section.ignoreRules" })}
          </h3>
          <WorkspaceFileSearchSection
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
          />
        </section>
      ) : null}
    </div>
  );
}
