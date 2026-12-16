/* eslint-disable max-lines -- 模型供应商卡片仍在迁移期集中维护多个紧耦合区块，后续拆分时再移除。 */
import {
  useCallback,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import type {
  ProviderSettingsFormProvider,
  ProviderSettingsFormModel,
} from "@/lib/providerSettingsFormTypes.js";
import type { ModelConnectivityResult } from "@zcode/shared";
import type { ProviderApiType } from "@zcode/provider";
import type { RemoteModelListingResult } from "@zcode/services";
import {
  TID_MODEL_PROVIDER_ADD_MODEL_BUTTON,
  TID_MODEL_PROVIDER_BASE_URL_INPUT,
  TID_MODEL_PROVIDER_FETCH_REMOTE_BUTTON,
  TID_MODEL_PROVIDER_FETCH_REMOTE_CONFIRM,
  TID_MODEL_PROVIDER_FETCH_REMOTE_ERROR,
  TID_MODEL_PROVIDER_FETCH_REMOTE_PANEL,
  TID_MODEL_PROVIDER_MODEL_DELETE_BUTTON,
  TID_MODEL_PROVIDER_MODEL_INPUT,
  TID_MODEL_PROVIDER_NAME_EDIT_BUTTON,
  TID_MODEL_PROVIDER_NAME_INPUT,
  TID_MODEL_PROVIDER_PROXY_MODE_SELECT,
  testId,
} from "@zcode/shared/test-ids";
import {
  CloudDownload,
  InfoIcon,
  LoaderCircle,
  LockKeyholeIcon,
  Plus,
  Pencil,
  Trash2,
  MoreHorizontal,
} from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useServices } from "@/hooks/useServices.js";
import { TECHNICAL_INPUT_ATTRIBUTES } from "@/lib/technicalInputAttributes.js";
import { ApiKeyInput } from "./ApiKeyInput.js";
import { ModelRowInput } from "./ProviderFormControls.js";
import { PresetProviderApiKeyBanner } from "./PresetProviderApiKeyBanner.js";
import { type ProviderModelDraftValues } from "@/settings/model-provider-section/ProviderModelMetadata.js";
import { ProviderModelMetadataDialog } from "@/settings/model-provider-section/ProviderModelMetadataDialog.js";
import {
  PROVIDER_CONNECTION_API_FORMATS,
  ProviderApiFormatSelect,
  resolveProviderConnectionApiFormatDisplayLabel,
} from "@/settings/model-provider-section/ProviderApiFormatSelect.js";
import { SortableProviderModelList } from "@/settings/model-provider-section/SortableProviderModelList.js";
import { useProviderModelDraft } from "@/settings/model-provider-section/useProviderModelDraft.js";
import { ProviderLogo } from "@/settings/model-provider-section/ProviderLogo.js";
import type { ProviderConfigObject } from "@zcode/provider";

export {
  resolveProviderConnectionApiFormatDisplayLabel,
  resolveProviderConnectionApiFormatOptions,
} from "@/settings/model-provider-section/ProviderApiFormatSelect.js";
export { formatModelContextWindowLabel } from "@/lib/tokenNumberFormat.js";

/** 供应商级网络出口策略。inherit 表示跟随全局代理配置。 */
export type ProviderProxyMode = "inherit" | "proxy" | "direct";
const PROXY_MODE_OPTIONS: readonly ProviderProxyMode[] = ["inherit", "proxy", "direct"];
const PROXY_MODE_SELECT_ID = "model-provider-proxy-mode";

export function resolveProviderApiFormatOptions(
  _provider: Pick<ProviderSettingsFormProvider, "config" | "models">,
): ProviderApiType[] {
  return [...PROVIDER_CONNECTION_API_FORMATS];
}

export function shouldShowProviderApiFormat(
  _provider: Pick<ProviderSettingsFormProvider, "providerId">,
): boolean {
  return true;
}

export function ProviderCardHeader({
  providerName,
  logo,
  editingName,
  nameValue,
  nameEditable = true,
  onNameChange,
  onNameBlur,
  onNameKeyDown,
  onNameCompositionEnd,
  onNameCompositionStart,
  onStartEditName,
  onDelete,
  actionsVisible = true,
  providerToggle,
}: {
  providerName: string;
  logo?: ProviderConfigObject["logo"];
  editingName: boolean;
  nameValue: string;
  nameEditable?: boolean;
  onNameChange: (value: string) => void;
  onNameBlur: () => void;
  onNameKeyDown: (event: ReactKeyboardEvent) => void;
  onNameCompositionEnd?: () => void;
  onNameCompositionStart?: () => void;
  onStartEditName: () => void;
  onDelete?: () => void;
  actionsVisible?: boolean;
  providerToggle?: ReactNode;
}) {
  const { intl } = useZCodeIntl();
  const renameRequestedRef = useRef(false);
  const secondaryActionsVisible = actionsVisible && (nameEditable || Boolean(onDelete));

  return (
    <div className="flex items-center justify-between gap-3" data-testid="model-provider-header">
      <div className="flex min-w-0 items-center gap-2">
        <ProviderLogo logo={logo} className="size-5" />
        {editingName ? (
          <Input
            {...TECHNICAL_INPUT_ATTRIBUTES}
            autoFocus
            data-testid={TID_MODEL_PROVIDER_NAME_INPUT}
            type="text"
            size="lg"
            className="w-auto min-w-0 text-ui-lg font-semibold"
            value={nameValue}
            onChange={(event) => onNameChange(event.target.value)}
            onCompositionEnd={onNameCompositionEnd}
            onCompositionStart={onNameCompositionStart}
            onBlur={onNameBlur}
            onKeyDown={onNameKeyDown}
          />
        ) : (
          <>
            <div className="min-w-0 truncate text-ui-lg font-semibold text-foreground">
              {providerName}
            </div>
          </>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {providerToggle}
        {secondaryActionsVisible ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="model-provider-actions-button"
                aria-label={intl.formatMessage({ id: "common.more" })}
              >
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              onCloseAutoFocus={(event) => {
                // 退场动画中的菜单仍会因鼠标移动抢焦点，必须关闭后再挂载并聚焦输入框。
                if (renameRequestedRef.current) {
                  event.preventDefault();
                  renameRequestedRef.current = false;
                  onStartEditName();
                }
              }}
            >
              {nameEditable ? (
                <DropdownMenuItem
                  data-testid={TID_MODEL_PROVIDER_NAME_EDIT_BUTTON}
                  onSelect={() => {
                    renameRequestedRef.current = true;
                  }}
                >
                  <Pencil className="size-3.5" />
                  {intl.formatMessage({ id: "settings.modelProvider.renameProvider" })}
                </DropdownMenuItem>
              ) : null}
              {nameEditable && onDelete ? <DropdownMenuSeparator /> : null}
              {onDelete ? (
                <DropdownMenuItem variant="destructive" onSelect={onDelete}>
                  <Trash2 className="size-3.5" />
                  {intl.formatMessage({ id: "common.delete" })}
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
    </div>
  );
}

export function ProviderConnectionSection({
  provider,
  readOnly,
  apiFormat,
  baseUrlValue,
  onApiFormatChange,
  onBaseUrlChange,
  onBaseUrlBlur,
  onBaseUrlKeyDown,
  onBaseUrlCompositionStart,
  onBaseUrlCompositionEnd,
  proxyMode,
  onProxyModeChange,
}: {
  provider: ProviderSettingsFormProvider;
  readOnly?: boolean;
  apiFormat: ProviderApiType;
  baseUrlValue: string;
  onApiFormatChange: (value: ProviderApiType) => void;
  onBaseUrlChange: (value: string) => void;
  onBaseUrlBlur: () => void;
  onBaseUrlKeyDown?: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  onBaseUrlCompositionStart?: () => void;
  onBaseUrlCompositionEnd?: () => void;
  /** 当前供应商的出口策略；未提供时整个选择器不渲染（只读视图与账号型供应商）。 */
  proxyMode?: ProviderProxyMode;
  onProxyModeChange?: (value: ProviderProxyMode) => void;
}) {
  const { intl } = useZCodeIntl();
  const showApiFormat = shouldShowProviderApiFormat(provider);
  const readOnlyBaseUrl = provider.config.api?.baseUrl ?? "";
  const resolvedApiFormat = provider.config.api?.type ?? "anthropic-messages";

  const renderReadOnlyField = (label: string, value: string) => (
    <div>
      <label className="mb-1 block text-ui-base text-foreground-subtle">{label}</label>
      <div className="flex min-h-8 items-center gap-2 rounded-lg border border-input-border bg-input px-3 py-1.5 text-ui-base text-foreground">
        <span className="min-w-0 flex-1 break-all">{value || "-"}</span>
        <span
          role="img"
          aria-label={intl.formatMessage(
            { id: "settings.modelProvider.readOnlyField" },
            { field: label },
          )}
          className="shrink-0 text-foreground-subtle"
        >
          <LockKeyholeIcon className="size-3.5" aria-hidden="true" />
        </span>
      </div>
    </div>
  );

  if (readOnly) {
    return (
      <>
        {renderReadOnlyField(
          intl.formatMessage({ id: "settings.modelProvider.baseUrl" }),
          readOnlyBaseUrl,
        )}
        {showApiFormat
          ? renderReadOnlyField(
              intl.formatMessage({ id: "settings.modelProvider.apiFormat" }),
              resolveProviderConnectionApiFormatDisplayLabel(intl, resolvedApiFormat),
            )
          : null}
      </>
    );
  }

  return (
    <>
      <div>
        <label className="mb-1 block text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "settings.modelProvider.baseUrl" })}
        </label>
        <Input
          {...TECHNICAL_INPUT_ATTRIBUTES}
          type="text"
          size="lg"
          data-testid={TID_MODEL_PROVIDER_BASE_URL_INPUT}
          value={baseUrlValue}
          placeholder={intl.formatMessage({
            id: "settings.modelProvider.baseUrlPlaceholder",
          })}
          onChange={(event) => onBaseUrlChange(event.target.value)}
          onBlur={onBaseUrlBlur}
          onKeyDown={onBaseUrlKeyDown}
          onCompositionStart={onBaseUrlCompositionStart}
          onCompositionEnd={onBaseUrlCompositionEnd}
        />
      </div>
      {showApiFormat ? (
        <div>
          <label className="mb-1 block text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "settings.modelProvider.apiFormat" })}
          </label>
          <ProviderApiFormatSelect value={apiFormat} onChange={onApiFormatChange} />
        </div>
      ) : null}
      {onProxyModeChange ? (
        <div>
          <label
            htmlFor={PROXY_MODE_SELECT_ID}
            className="mb-1 block text-ui-base text-foreground-subtle"
          >
            {intl.formatMessage({ id: "settings.modelProvider.proxyMode" })}
          </label>
          <select
            id={PROXY_MODE_SELECT_ID}
            data-testid={TID_MODEL_PROVIDER_PROXY_MODE_SELECT}
            className="h-9 w-full rounded-lg border border-input-border bg-input px-2 text-ui-base text-foreground"
            value={proxyMode ?? "inherit"}
            onChange={(event) => onProxyModeChange(event.target.value as ProviderProxyMode)}
          >
            {PROXY_MODE_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {intl.formatMessage({ id: `settings.modelProvider.proxyMode.${option}` })}
              </option>
            ))}
          </select>
          <p className="mt-1 text-ui-smaller text-foreground-subtle">
            {intl.formatMessage({
              id: `settings.modelProvider.proxyMode.${proxyMode ?? "inherit"}.hint`,
            })}
          </p>
        </div>
      ) : null}
    </>
  );
}

export function ProviderApiKeySection({
  apiKeyValue,
  apiKeyVisible,
  readOnly,
  presetApiKeyUrl,
  onOpenPresetApiKey,
  onApiKeyChange,
  onApiKeyBlur,
  onApiKeyKeyDown,
  onApiKeyCompositionStart,
  onApiKeyCompositionEnd,
  onToggleApiKeyVisibility,
}: {
  apiKeyValue: string;
  apiKeyVisible: boolean;
  readOnly?: boolean;
  presetApiKeyUrl?: string;
  onOpenPresetApiKey?: () => void;
  onApiKeyChange: (value: string) => void;
  onApiKeyBlur: () => void;
  onApiKeyKeyDown?: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  onApiKeyCompositionStart?: () => void;
  onApiKeyCompositionEnd?: () => void;
  onToggleApiKeyVisibility: () => void;
}) {
  const { intl } = useZCodeIntl();

  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <label className="block text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "settings.modelProvider.apiKey" })}
        </label>
        {presetApiKeyUrl && onOpenPresetApiKey ? (
          <PresetProviderApiKeyBanner onOpenApiKey={onOpenPresetApiKey} />
        ) : null}
      </div>
      <ApiKeyInput
        value={apiKeyValue}
        visible={apiKeyVisible}
        readOnly={readOnly}
        onChange={onApiKeyChange}
        onBlur={onApiKeyBlur}
        onKeyDown={onApiKeyKeyDown}
        onCompositionStart={onApiKeyCompositionStart}
        onCompositionEnd={onApiKeyCompositionEnd}
        onToggleVisibility={onToggleApiKeyVisibility}
      />
    </div>
  );
}

/** 远程模型列表里的一个候选项。 */
interface RemoteModelCandidate {
  modelId: string;
  displayName?: string;
  /** 该模型已在本地配置中，不再重复添加，列表里作为「已配置」展示。 */
  alreadyConfigured: boolean;
}

/** 远程模型预览与勾选面板：只负责呈现与选择，写入由调用方的既有保存链路完成。 */
function RemoteModelPicker({
  endpoint,
  candidates,
  selected,
  onToggle,
  onToggleAll,
  onCancel,
  onConfirm,
  saving,
}: {
  endpoint: string;
  candidates: readonly RemoteModelCandidate[];
  selected: ReadonlySet<string>;
  onToggle: (modelId: string) => void;
  onToggleAll: () => void;
  onCancel: () => void;
  onConfirm: () => void;
  saving: boolean;
}) {
  const { intl } = useZCodeIntl();
  const selectable = candidates.filter((item) => !item.alreadyConfigured);
  const selectedCount = selectable.filter((item) => selected.has(item.modelId)).length;
  const allSelected = selectable.length > 0 && selectedCount === selectable.length;

  return (
    <div
      className="mb-3 overflow-hidden rounded-lg border border-input-border bg-input"
      data-testid={TID_MODEL_PROVIDER_FETCH_REMOTE_PANEL}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-input-border px-3 py-2">
        <div className="min-w-0">
          <p className="text-ui-base text-foreground">
            {intl.formatMessage({ id: "settings.modelProvider.fetchRemoteModels.title" })}
          </p>
          <p className="truncate text-ui-smaller text-foreground-subtle" title={endpoint}>
            {endpoint}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {selectable.length > 0 ? (
            <Button type="button" variant="ghost" size="sm" onClick={onToggleAll} disabled={saving}>
              {intl.formatMessage({
                id: allSelected
                  ? "settings.modelProvider.fetchRemoteModels.clearAll"
                  : "settings.modelProvider.fetchRemoteModels.selectAll",
              })}
            </Button>
          ) : null}
          <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={saving}>
            {intl.formatMessage({ id: "common.cancel" })}
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={onConfirm}
            disabled={saving || selectedCount === 0}
            data-testid={TID_MODEL_PROVIDER_FETCH_REMOTE_CONFIRM}
          >
            {intl.formatMessage(
              { id: "settings.modelProvider.fetchRemoteModels.confirm" },
              { count: selectedCount },
            )}
          </Button>
        </div>
      </div>
      <ul className="max-h-64 overflow-y-auto">
        {candidates.map((candidate) => {
          const disabled = candidate.alreadyConfigured || saving;
          return (
            <li
              key={candidate.modelId}
              className="flex items-center gap-2 border-b border-input-border/60 px-3 py-1.5 last:border-b-0"
            >
              <input
                type="checkbox"
                className="size-3.5 shrink-0"
                checked={!candidate.alreadyConfigured && selected.has(candidate.modelId)}
                disabled={disabled}
                onChange={() => onToggle(candidate.modelId)}
                aria-label={candidate.modelId}
              />
              <span className="min-w-0 flex-1 truncate text-ui-base text-foreground">
                {candidate.modelId}
              </span>
              {candidate.displayName ? (
                <span className="max-w-40 truncate text-ui-smaller text-foreground-subtle">
                  {candidate.displayName}
                </span>
              ) : null}
              {candidate.alreadyConfigured ? (
                <span className="shrink-0 text-ui-smaller text-foreground-subtle">
                  {intl.formatMessage({
                    id: "settings.modelProvider.fetchRemoteModels.alreadyConfigured",
                  })}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function createEmptyModel(): ProviderSettingsFormModel {
  return {
    kind: "candidate",
    modelId: "",
    builtin: false,
    personalConfig: {},
    // 空 ID 尚未解析模型配置，硬编码档位会被误认为智能推荐。
    config: {
      properties: { supportsToolCall: true },
    },
    hasPersonalConfig: false,
    executable: false,
    selectable: false,
  };
}

export function ProviderModelsSection({
  providerId,
  providerName,
  providerEnabled = true,
  providerAccess,
  models,
  onTestModel,
  onModelCommit,
  onModelEnabledChange,
  onDeleteModel,
  onAddModel,
  onReorderModelIds,
  settingsRevision = 0,
  onFetchRemoteModels,
}: {
  providerId: string;
  providerName?: string;
  providerEnabled?: boolean;
  providerAccess?: ProviderConfigObject["access"];
  models: ProviderSettingsFormModel[];
  onTestModel?: (model: string) => Promise<ModelConnectivityResult>;
  /** 拉取远程模型列表；未提供时不渲染拉取按钮（只读或账号型供应商）。 */
  onFetchRemoteModels?: () => Promise<RemoteModelListingResult>;
  onModelCommit: (
    originalModelId: string,
    model: ProviderSettingsFormModel,
    basedOnRevision: number,
  ) => void | Promise<void>;
  onDeleteModel: (modelId: string) => void;
  onModelEnabledChange?: (modelId: string, enabled: boolean) => void | Promise<void>;
  onAddModel: (model: ProviderSettingsFormModel) => void | Promise<void>;
  onReorderModelIds?: (modelIds: string[]) => void;
  settingsRevision?: number;
}) {
  const { intl } = useZCodeIntl();
  const { providerSettingsService } = useServices();
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [addSaving, setAddSaving] = useState(false);
  const addSavingRef = useRef(false);
  const [addCommitError, setAddCommitError] = useState<string | null>(null);
  const [addModel] = useState(createEmptyModel);
  const [addDraftErrorField, setAddDraftErrorField] = useState<
    | "id"
    | "contextWindow"
    | "maxOutputTokens"
    | "inputFormat"
    | "reasoningLevelValues"
    | "reasoningLevelMap"
    | null
  >(null);
  const resolveAddModelConfig = useCallback(
    (modelId: string) => providerSettingsService.resolveModelConfig({ providerId, modelId }),
    [providerId, providerSettingsService],
  );
  const editor = useProviderModelDraft({
    model: addModel,
    open: addDialogOpen,
    scopeKey: providerId,
    resolve: resolveAddModelConfig,
  });
  const { draft: addDraft } = editor;

  const openAddDialog = useCallback(() => {
    editor.reset(createEmptyModel());
    setAddDraftErrorField(null);
    setAddCommitError(null);
    setAddDialogOpen(true);
  }, [editor.reset]);

  const updateAddDraft = (patch: Partial<ProviderModelDraftValues>) => {
    editor.change(patch);
    setAddDraftErrorField(null);
  };

  const cancelAddDialog = () => {
    setAddDialogOpen(false);
    editor.reset(createEmptyModel());
    setAddDraftErrorField(null);
    editor.cancel();
  };

  const handleAddDialogOpenChange = useCallback(
    (open: boolean) => {
      // 保存中的关闭/再打开会让旧请求结束掉新草稿，等待本次提交完成再结束编辑。
      if (addSavingRef.current) return;
      if (!open) {
        cancelAddDialog();
        return;
      }
      setAddDialogOpen(true);
    },
    [cancelAddDialog],
  );

  const commitAddDraft = useCallback(async (): Promise<boolean> => {
    if (addSavingRef.current) return false;
    addSavingRef.current = true;
    setAddSaving(true);
    setAddCommitError(null);
    try {
      const result = await editor.commit();
      if (result.status === "invalid") {
        setAddDraftErrorField(result.field);
        return false;
      }
      // 过去只发起异步添加就关闭弹窗，失败后输入也丢了；以实际保存完成作为结束边界。
      await onAddModel(result.model);
      setAddDialogOpen(false);
      editor.reset(createEmptyModel());
      return true;
    } catch (error) {
      setAddCommitError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      addSavingRef.current = false;
      setAddSaving(false);
    }
  }, [editor, onAddModel]);
  const addDraftErrorMessage = addDraftErrorField
    ? intl.formatMessage({
        id: `settings.modelProvider.modelMetadata.invalid.${addDraftErrorField}`,
      })
    : null;

  // ── 远程模型拉取 ──────────────────────────────────────────────
  // 只做「预览 + 勾选 + 逐个走既有 onAddModel」：不新建保存通道，
  // 已配置的模型不会被覆盖，用户手填的自定义模型也不会丢。
  const [remoteFetchState, setRemoteFetchState] = useState<"idle" | "loading">("idle");
  const [remoteFetchError, setRemoteFetchError] = useState<string | null>(null);
  const [remoteEndpoint, setRemoteEndpoint] = useState("");
  const [remoteCandidates, setRemoteCandidates] = useState<RemoteModelCandidate[]>([]);
  const [remoteSelected, setRemoteSelected] = useState<ReadonlySet<string>>(new Set());
  const [remoteImporting, setRemoteImporting] = useState(false);

  const handleFetchRemoteModels = useCallback(async () => {
    if (!onFetchRemoteModels || remoteFetchState === "loading") return;
    setRemoteFetchState("loading");
    setRemoteFetchError(null);
    try {
      const result = await onFetchRemoteModels();
      if (!result.success) {
        setRemoteFetchError(result.error.message);
        return;
      }
      const existing = new Set(models.map((model) => model.modelId));
      const candidates: RemoteModelCandidate[] = result.models.map((entry) => ({
        modelId: entry.modelId,
        displayName: entry.displayName,
        alreadyConfigured: existing.has(entry.modelId),
      }));
      setRemoteEndpoint(result.endpoint);
      setRemoteCandidates(candidates);
      // 默认勾选「远程有、本地没有」的项：这是用户点这个按钮最可能想要的结果。
      setRemoteSelected(
        new Set(candidates.filter((item) => !item.alreadyConfigured).map((item) => item.modelId)),
      );
    } catch (error) {
      setRemoteFetchError(error instanceof Error ? error.message : String(error));
    } finally {
      setRemoteFetchState("idle");
    }
  }, [models, onFetchRemoteModels, remoteFetchState]);

  const toggleRemoteCandidate = useCallback((modelId: string) => {
    setRemoteSelected((current) => {
      const next = new Set(current);
      if (next.has(modelId)) next.delete(modelId);
      else next.add(modelId);
      return next;
    });
  }, []);

  const toggleAllRemoteCandidates = useCallback(() => {
    setRemoteSelected((current) => {
      const selectable = remoteCandidates.filter((item) => !item.alreadyConfigured);
      const allSelected = selectable.every((item) => current.has(item.modelId));
      return allSelected ? new Set() : new Set(selectable.map((item) => item.modelId));
    });
  }, [remoteCandidates]);

  const closeRemotePicker = useCallback(() => {
    setRemoteCandidates([]);
    setRemoteSelected(new Set());
    setRemoteEndpoint("");
    setRemoteFetchError(null);
  }, []);

  const confirmRemoteModels = useCallback(async () => {
    if (remoteImporting) return;
    const targets = remoteCandidates.filter(
      (item) => !item.alreadyConfigured && remoteSelected.has(item.modelId),
    );
    if (targets.length === 0) {
      closeRemotePicker();
      return;
    }
    setRemoteImporting(true);
    try {
      // 逐个添加：走既有 onAddModel，让每个模型都得到完整校验与错误定位。
      // 一个失败不阻断其余，最后统一汇报。
      const failed: string[] = [];
      for (const target of targets) {
        try {
          await onAddModel({ ...createEmptyModel(), modelId: target.modelId });
        } catch {
          failed.push(target.modelId);
        }
      }
      if (failed.length > 0) {
        setRemoteFetchError(
          intl.formatMessage(
            { id: "settings.modelProvider.fetchRemoteModels.partialFailure" },
            { models: failed.join(", ") },
          ),
        );
        // 失败的留在列表里让用户重试，成功的不再显示。
        setRemoteCandidates((current) =>
          current.filter((item) => failed.includes(item.modelId) || item.alreadyConfigured),
        );
        setRemoteSelected(new Set(failed));
      } else {
        closeRemotePicker();
      }
    } finally {
      setRemoteImporting(false);
    }
  }, [closeRemotePicker, intl, onAddModel, remoteCandidates, remoteImporting, remoteSelected]);

  return (
    <div>
      <div className="mb-1 flex flex-wrap items-center justify-between gap-3">
        <span className="text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "settings.modelProvider.models" })}
        </span>
        <div className="flex items-center gap-2">
          {onFetchRemoteModels ? (
            <Button
              type="button"
              variant="secondary"
              size="default"
              className="rounded-lg"
              data-testid={TID_MODEL_PROVIDER_FETCH_REMOTE_BUTTON}
              disabled={remoteFetchState === "loading"}
              onClick={() => void handleFetchRemoteModels()}
            >
              {remoteFetchState === "loading" ? (
                <LoaderCircle
                  data-icon="inline-start"
                  className="animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <CloudDownload data-icon="inline-start" aria-hidden="true" />
              )}
              {intl.formatMessage({ id: "settings.modelProvider.fetchRemoteModels" })}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            size="default"
            className="rounded-lg"
            data-testid={TID_MODEL_PROVIDER_ADD_MODEL_BUTTON}
            onClick={openAddDialog}
          >
            <Plus data-icon="inline-start" aria-hidden="true" />
            {intl.formatMessage({ id: "settings.modelProvider.addModel" })}
          </Button>
        </div>
      </div>
      {remoteFetchError ? (
        <p
          className="mb-2 text-ui-smaller text-destructive"
          role="alert"
          data-testid={TID_MODEL_PROVIDER_FETCH_REMOTE_ERROR}
        >
          {remoteFetchError}
        </p>
      ) : null}
      {remoteCandidates.length > 0 ? (
        <RemoteModelPicker
          endpoint={remoteEndpoint}
          candidates={remoteCandidates}
          selected={remoteSelected}
          onToggle={toggleRemoteCandidate}
          onToggleAll={toggleAllRemoteCandidates}
          onCancel={closeRemotePicker}
          onConfirm={() => void confirmRemoteModels()}
          saving={remoteImporting}
        />
      ) : null}
      {models.length > 0 ? (
        <div className="overflow-hidden rounded-lg border border-input-border bg-input">
          <SortableProviderModelList
            modelIds={models.map((model) => model.modelId)}
            sortableModelIds={models.map((model) => model.modelId)}
            onReorder={onReorderModelIds}
            renderModel={(_modelId, index) => {
              const model = models[index]!;
              const inputFormat = model.config.properties?.inputFormat;
              const outputFormat = model.config.properties?.outputFormat;
              const completeProperties =
                model.config.properties?.contextWindow != null &&
                inputFormat?.supportsText != null &&
                inputFormat.supportsImage != null &&
                inputFormat.supportsVideo != null &&
                inputFormat.supportsAudio != null &&
                inputFormat.supportsPdf != null &&
                outputFormat?.supportsText != null;
              return (
                <>
                  <ModelRowInput
                    key={`${providerId}/${model.modelId}`}
                    providerId={providerId}
                    providerName={providerName}
                    providerEnabled={providerEnabled}
                    providerAccess={providerAccess}
                    inputTestId={testId(TID_MODEL_PROVIDER_MODEL_INPUT, String(index))}
                    deleteTestId={testId(TID_MODEL_PROVIDER_MODEL_DELETE_BUTTON, String(index))}
                    model={model}
                    onCommit={(value, basedOnRevision) =>
                      onModelCommit(model.modelId, value, basedOnRevision)
                    }
                    onResolveDraft={(nextModelId, personalConfig) =>
                      providerSettingsService.resolveModelConfig({
                        providerId,
                        originalModelId: model.modelId,
                        modelId: nextModelId,
                        personalConfig: structuredClone(personalConfig),
                      })
                    }
                    settingsRevision={settingsRevision}
                    onDelete={!model.builtin ? () => onDeleteModel(model.modelId) : undefined}
                    onEnabledChange={(enabled) => {
                      void Promise.resolve(onModelEnabledChange?.(model.modelId, enabled)).catch(
                        () => undefined,
                      );
                    }}
                    onTest={onTestModel}
                  />
                  {!completeProperties && (
                    <div className="px-3 pb-2 text-ui-sm text-destructive">
                      {model.issues?.[0]?.message ??
                        intl.formatMessage({ id: "settings.modelProvider.modelConfigIncomplete" })}
                    </div>
                  )}
                </>
              );
            }}
          />
        </div>
      ) : (
        <div className="mt-1 flex h-12 items-center justify-start gap-2 rounded-lg border border-dashed border-border px-4 text-left text-ui-base text-foreground-subtle">
          <InfoIcon className="size-4 shrink-0" aria-hidden="true" />
          {intl.formatMessage({ id: "settings.modelProvider.modelsEmpty" })}
        </div>
      )}
      <>
        <ProviderModelMetadataDialog
          onRestore={() => {
            setAddDraftErrorField(null);
            setAddCommitError(null);
            void editor
              .restore()
              .catch((error) =>
                setAddCommitError(error instanceof Error ? error.message : String(error)),
              );
          }}
          mode="add"
          open={addDialogOpen}
          draft={addDraft}
          draftErrorMessage={addCommitError ?? addDraftErrorMessage}
          draftErrorField={addDraftErrorField}
          inheritedConfig={editor.inheritedConfig}
          overrideFields={editor.overrides}
          onOpenChange={handleAddDialogOpenChange}
          onDraftChange={updateAddDraft}
          onCommit={commitAddDraft}
          saving={addSaving}
          modelConfigResolutionPending={editor.pending}
          modelDefaultsLoaded={editor.defaultsLoaded}
          onModelIdBlur={() => {
            void editor.flush().catch(() => undefined);
          }}
        />
      </>
    </div>
  );
}
