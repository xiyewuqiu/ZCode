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
import { memo, useEffect, useState } from "react";
import { resolveWorkspaceKey } from "@zcode/shared";
import { TID_SETTINGS_INDEX_LIST } from "@zcode/shared/test-ids";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useBaseWorkspaceServices, useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { WorkspaceFileSearchSection } from "@/settings/WorkspaceFileSearchSection.js";
import { ContextEmbeddingCard, ContextRerankCard } from "./ContextEndpointCard.js";
import { IndexDeleteDialog } from "./IndexDeleteDialog.js";
import { IndexOverviewSummary } from "./IndexOverviewSummary.js";
import { IndexWorkspaceRow } from "./IndexWorkspaceRow.js";
import { PromptEnhancerCard } from "./PromptEnhancerCard.js";
import type { ContextEngineSettingsSectionProps } from "./contract.js";
import { getWorkspaceIndexActions } from "./indexRowActions.js";
import type { IndexWorkspaceTarget } from "./indexWorkspaceRouting.js";
import { useIndexOverview } from "./useIndexOverview.js";

const IndexIgnoreRules = memo(function IndexIgnoreRules({ target }: { target: IndexWorkspaceTarget }) {
  const { intl } = useZCodeIntl();
  // 现有编辑器只接收路径和 identity。必须验证它自己会选中同一个连接，不能把未绑定的远端路径交给本机。
  const route = useWorkspaceServicesResolution(target.path, undefined, target.workspaceIdentity);
  if (
    !route.rpcReady ||
    route.services.contextService !== target.service ||
    (route.remoteSessionId ?? undefined) !== target.remoteSessionId
  ) return null;

  return (
    <section className="space-y-3">
      <h3 className="text-ui-sm font-semibold uppercase tracking-wide text-foreground-subtle">
        {intl.formatMessage({ id: "settings.contextEngine.section.ignoreRules" })}
      </h3>
      <WorkspaceFileSearchSection
        workspacePath={target.path}
        workspaceIdentity={target.workspaceIdentity}
      />
    </section>
  );
});

export function ContextEngineSettingsSection({
  workspacePath,
  workspaceIdentity,
  workspaceTabId,
  remoteSessionId,
}: ContextEngineSettingsSectionProps) {
  const { intl } = useZCodeIntl();
  // 共享模型、凭据与最近本机目录固定走 base；工作区索引不能继承同一个本机 Host。
  const base = useBaseWorkspaceServices();
  const platform = useOptionalPlatform();
  const {
    settings: sharedSettings,
    loading: sharedSettingsLoading,
    update: updateSharedSettings,
  } = useSettings({ services: base });
  // hook 在路由存在期间保留目标引用。确认只认打开时的这一代，不能跨过移除后重现的同名行。
  const [deleteTarget, setDeleteTarget] = useState<IndexWorkspaceTarget | null>(null);
  const settingsUnavailable = sharedSettingsLoading && sharedSettings === null;

  const overview = useIndexOverview(sharedSettings?.recentProjects, platform);
  const activeKey = resolveWorkspaceKey({ workspacePath: workspacePath ?? "", workspaceIdentity });
  const activeSession = remoteSessionId?.trim();
  const activeTarget = overview.rows.find(({ target }) => {
    if (!workspacePath || target.path !== workspacePath) return false;
    if (workspaceTabId && target.tabId !== workspaceTabId) return false;
    // 身份已知时由路由层校验当前 attachment；不能让 tab 上尚未回填的旧 session 挡住同源重连。
    if (workspaceIdentity?.trim()) return target.workspaceKey === activeKey;
    if (activeSession && target.remoteSessionId !== activeSession) return false;
    // 旧远端 tab 的 identity 可能由 attachment 补齐；用原 tab 或连接定位，不能改选同路径本机行。
    return Boolean(workspaceTabId || activeSession) || target.workspaceKey === activeKey;
  })?.target;
  const deleteRow = deleteTarget
    ? overview.rows.find((row) => row.target === deleteTarget)
    : undefined;
  const deleteActions = deleteRow && getWorkspaceIndexActions(deleteRow);
  const showDeleteDialog = deleteActions?.delete;
  useEffect(() => {
    // 断连、换绑或目标移除后旧确认即失效，重连也不能复用已输入的确认词。
    if (deleteTarget && !showDeleteDialog) setDeleteTarget(null);
  }, [deleteTarget, showDeleteDialog]);

  const handleExport = async (target: IndexWorkspaceTarget) => {
    const result = await overview.runAction(target, "export");
    if (!result || result.canceled) return;
    if (result.ok) {
      // Web 的 saveFile 只确认下载已发起，不返回落盘路径；只有未提供该能力时才走剪贴板。
      toast(
        result.path
          ? intl.formatMessage(
              { id: "settings.contextEngine.index.exportSaved" },
              { path: result.path },
            )
          : intl.formatMessage({
              id: platform?.saveFile
                ? "fileActions.downloadStarted"
                : "settings.contextEngine.index.exportCopied",
            }),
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
                key={row.target.workspaceKey}
                row={row}
                active={row.target === activeTarget}
                onOpen={() => overview.openWorkspace(row.target)}
                onRebuild={() => void overview.runAction(row.target, "rebuild")}
                onPause={() => void overview.runAction(row.target, "pause")}
                onResume={() => void overview.runAction(row.target, "resume")}
                onCancel={() => void overview.runAction(row.target, "cancel")}
                onEnable={() => void overview.runAction(row.target, "enable")}
                onDisable={() => void overview.runAction(row.target, "disable")}
                onExport={() => void handleExport(row.target)}
                onDelete={() => setDeleteTarget(row.target)}
              />
            ))}
          </div>
        )}
      </section>

      {deleteRow && showDeleteDialog ? (
        <IndexDeleteDialog
          key={`${deleteRow.target.workspaceKey}:${deleteRow.target.routeVersion}`}
          target={deleteRow.target}
          confirmDisabled={deleteActions.deleteDisabled}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={(target) => {
            // 使用当前行的 Host/attachment；runAction 仍会在调用前复核路由所有权，旧连接不能删同路径新行。
            setDeleteTarget(null);
            void overview.runAction(target, "delete");
          }}
        />
      ) : null}

      <ContextModelSettings
        sharedSettings={sharedSettings}
        updateSharedSettings={updateSharedSettings}
        settingsUnavailable={settingsUnavailable}
      />
      {activeTarget?.service ? (
        <IndexIgnoreRules key={activeTarget.routeVersion} target={activeTarget} />
      ) : null}
    </div>
  );
}

// 模型表单与索引推送无关。草稿留在表单里，输入和高频进度都不应重渲染另一侧。
const ContextModelSettings = memo(function ContextModelSettings({
  sharedSettings,
  updateSharedSettings,
  settingsUnavailable,
}: {
  sharedSettings: ReturnType<typeof useSettings>["settings"];
  updateSharedSettings: ReturnType<typeof useSettings>["update"];
  settingsUnavailable: boolean;
}) {
  const { intl } = useZCodeIntl();
  const { modelSelectionService, credentialService, contextService } = useBaseWorkspaceServices();
  const [embeddingDraftUrl, setEmbeddingDraftUrl] = useState<string | undefined>(undefined);
  return (
    <>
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
    </>
  );
});
