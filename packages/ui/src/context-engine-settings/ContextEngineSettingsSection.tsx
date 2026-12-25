/**
 * 「上下文与增强」设置页主体 —— v3 全局唯一的索引管理入口。
 *
 * 结构（docs/specs/code-index-v3.md §2）：
 * 1. 全局汇总：工作区数 / 文件 / chunk / 符号 / 向量 / 正在索引 / 失败 / 总占用；
 * 2. 工作区列表：每行一个工作区（建没建、建到哪、全不全、何时建 + 行内动作）；
 * 3. 现有配置：提示词增强模型、Embedding、Rerank、`.zcodeignore`，原样平移。
 *
 * 不新增 SettingsSectionId / 侧栏项 / 模块目录：这里只是原 `contextEngine` 区块的新外壳。
 */
import { useMemo, useState } from "react";
import { TID_SETTINGS_INDEX_LIST } from "@zcode/shared/test-ids";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { WorkspaceFileSearchSection } from "@/settings/WorkspaceFileSearchSection.js";
import { ContextEmbeddingCard, ContextRerankCard } from "./ContextEndpointCard.js";
import { IndexDeleteDialog } from "./IndexDeleteDialog.js";
import { IndexOverviewSummary } from "./IndexOverviewSummary.js";
import { IndexWorkspaceRow } from "./IndexWorkspaceRow.js";
import { PromptEnhancerCard } from "./PromptEnhancerCard.js";
import type { ContextEngineSettingsSectionProps } from "./contract.js";
import { useIndexOverview, type IndexWorkspaceTarget } from "./useIndexOverview.js";

export function ContextEngineSettingsSection({
  workspacePath,
  workspaceIdentity,
}: ContextEngineSettingsSectionProps) {
  const { intl } = useZCodeIntl();
  const { modelSelectionService, credentialService, contextService } = useServices();
  const platform = useOptionalPlatform();
  const {
    settings: sharedSettings,
    loading: sharedSettingsLoading,
    update: updateSharedSettings,
  } = useSettings();
  const [embeddingDraftUrl, setEmbeddingDraftUrl] = useState<string | undefined>(undefined);
  // 删除目标在打开对话框时冻结：行内状态随后变化不能改写用户正在确认的对象。
  const [deleteTarget, setDeleteTarget] = useState<IndexWorkspaceTarget | null>(null);
  const settingsUnavailable = sharedSettingsLoading && sharedSettings === null;

  const overview = useIndexOverview(contextService, platform);
  const normalizedWorkspacePath = workspacePath?.trim() ?? "";
  const pendingDelete = useMemo(
    () =>
      deleteTarget
        ? overview.rows.find((row) => row.target.path === deleteTarget.path)?.pending === "delete"
        : false,
    [deleteTarget, overview.rows],
  );

  const handleExport = async (path: string) => {
    const result = await overview.exportDiagnostics(path);
    if (result.canceled) return;
    if (result.ok) {
      toast(
        platform?.saveFile && result.path
          ? intl.formatMessage(
              { id: "settings.contextEngine.index.exportSaved" },
              { path: result.path },
            )
          : intl.formatMessage({ id: "settings.contextEngine.index.exportCopied" }),
      );
      return;
    }
    toast(intl.formatMessage({ id: "settings.contextEngine.index.exportFailed" }), {
      variant: "warning",
    });
  };

  return (
    <div className="space-y-6">
      <p className="text-ui-base leading-6 text-foreground-subtle">
        {intl.formatMessage({ id: "settings.contextEngine.description" })}
      </p>

      <section className="space-y-3">
        <h3 className="text-ui-sm font-semibold uppercase tracking-wide text-foreground-subtle">
          {intl.formatMessage({ id: "settings.contextEngine.section.index" })}
        </h3>
        <IndexOverviewSummary
          totals={overview.totals}
          rootInfo={overview.rootInfo}
          supportsList={overview.supportsList}
          {...(overview.readError ? { readError: overview.readError } : {})}
        />
        {/* 静态提示，不做任何自动探测：建不建索引只由用户点「启用索引」决定。 */}
        <p className="text-ui-xs leading-5 text-foreground-subtle">
          {intl.formatMessage({ id: "settings.contextEngine.index.enableHint" })}
        </p>
        {overview.rows.length === 0 ? (
          <div className="rounded-xl border border-border bg-card px-4 py-3.5 text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.contextEngine.dashboard.noWorkspace" })}
          </div>
        ) : (
          <div className="flex flex-col gap-2.5" data-testid={TID_SETTINGS_INDEX_LIST}>
            {overview.rows.map((row) => (
              <IndexWorkspaceRow
                key={row.target.path}
                row={row}
                supportsLifecycle={overview.supportsLifecycle}
                supportsExport={typeof contextService.exportDiagnostics === "function"}
                supportsDelete={typeof contextService.deleteIndex === "function"}
                supportsIndexToggle={overview.supportsIndexToggle}
                active={
                  normalizedWorkspacePath.length > 0 && row.target.path === normalizedWorkspacePath
                }
                onOpen={() => overview.openWorkspace(row.target.path, row.target.workspaceIdentity)}
                onRebuild={() => void overview.rebuild(row.target.path)}
                onPause={() => void overview.pause(row.target.path)}
                onResume={() => void overview.resume(row.target.path)}
                onCancel={() => void overview.cancel(row.target.path)}
                onEnable={() => void overview.enable(row.target.path)}
                onDisable={() => void overview.disable(row.target.path)}
                onExport={() => void handleExport(row.target.path)}
                onDelete={() => setDeleteTarget(row.target)}
              />
            ))}
          </div>
        )}
      </section>

      <IndexDeleteDialog
        target={deleteTarget}
        pending={pendingDelete}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={(target) => {
          setDeleteTarget(null);
          void overview.remove(target.path);
        }}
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
