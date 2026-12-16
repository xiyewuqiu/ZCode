/* eslint-disable max-lines -- 模型供应商卡片仍在迁移期集中维护多个紧耦合区块，后续拆分时再移除。 */
import {
  useCallback,
  useId,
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
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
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
  // label 与触发器、触发器与说明都要靠 id 关联；原先写死常量在多卡片/多窗口渲染时会产生重复 id。
  const baseUrlInputId = useId();
  const apiFormatTriggerId = useId();
  const proxyTriggerId = useId();
  const proxyHintId = useId();
  const showApiFormat = shouldShowProviderApiFormat(provider);
  const readOnlyBaseUrl = provider.config.api?.baseUrl ?? "";
  const resolvedApiFormat = provider.config.api?.type ?? "anthropic-messages";
  // 未设置等价于 inherit；这里只服务于可编辑态，只读态沿用原行为不展示该字段。
  const resolvedProxyMode: ProviderProxyMode = proxyMode ?? "inherit";

  const renderReadOnlyField = (label: string, value: string) => (
    <div>
      {/* 只读态展示的是静态文本，没有可关联的控件；用 label 元素会留下指向空目标的悬空标签，
          screen reader 会报「label 未关联表单控件」。 */}
      <span className="mb-1 block text-ui-base text-foreground-subtle">{label}</span>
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
        <label htmlFor={baseUrlInputId} className="mb-1 block text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "settings.modelProvider.baseUrl" })}
        </label>
        <Input
          {...TECHNICAL_INPUT_ATTRIBUTES}
          id={baseUrlInputId}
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
          <label
            htmlFor={apiFormatTriggerId}
            className="mb-1 block text-ui-base text-foreground-subtle"
          >
            {intl.formatMessage({ id: "settings.modelProvider.apiFormat" })}
          </label>
          <ProviderApiFormatSelect
            triggerId={apiFormatTriggerId}
            value={apiFormat}
            onChange={onApiFormatChange}
          />
        </div>
      ) : null}
      {onProxyModeChange ? (
        <div>
          <label
            htmlFor={proxyTriggerId}
            className="mb-1 block text-ui-base text-foreground-subtle"
          >
            {intl.formatMessage({ id: "settings.modelProvider.proxyMode" })}
          </label>
          {/* 与 API 格式选择器统一为 Radix Select：原生 select 在桌面端外观、展开层和键盘行为
              都与同页其它下拉不一致（原生弹层跟随系统主题，深色主题下会闪白）。 */}
          <Select
            value={resolvedProxyMode}
            onValueChange={(next) => onProxyModeChange(next as ProviderProxyMode)}
          >
            <SelectTrigger
              id={proxyTriggerId}
              data-testid={TID_MODEL_PROVIDER_PROXY_MODE_SELECT}
              size="lg"
              className="w-full justify-between"
              aria-describedby={proxyHintId}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start">
              {PROXY_MODE_OPTIONS.map((option) => (
                <SelectItem key={option} value={option}>
                  {intl.formatMessage({ id: `settings.modelProvider.proxyMode.${option}` })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {/* 说明用 ui-sm：原 ui-smaller 不是仓库内存在的字号令牌，实际会继承父级字号。 */}
          <p id={proxyHintId} className="mt-1 text-ui-sm text-foreground-subtle">
            {intl.formatMessage({
              id: `settings.modelProvider.proxyMode.${resolvedProxyMode}.hint`,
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
  loading,
}: {
  endpoint: string;
  candidates: readonly RemoteModelCandidate[];
  selected: ReadonlySet<string>;
  onToggle: (modelId: string) => void;
  onToggleAll: () => void;
  onCancel: () => void;
  onConfirm: () => void;
  saving: boolean;
  /** 再次拉取进行中：列表是上一轮结果，必须显式提示而不是让人误以为已是最新。 */
  loading: boolean;
}) {
  const { intl } = useZCodeIntl();
  const selectable = candidates.filter((item) => !item.alreadyConfigured);
  const selectedCount = selectable.filter((item) => selected.has(item.modelId)).length;
  const allSelected = selectable.length > 0 && selectedCount === selectable.length;
  const title = intl.formatMessage({ id: "settings.modelProvider.fetchRemoteModels.title" });

  return (
    <div
      className="mb-3 overflow-hidden rounded-lg border border-input-border bg-input"
      data-testid={TID_MODEL_PROVIDER_FETCH_REMOTE_PANEL}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-input-border px-3 py-2">
        {/* min-w-0 + flex-1 保证 endpoint 真的能截断，而不是把操作按钮挤出面板。 */}
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-ui-base text-foreground">
            {title}
            {/* 重新拉取期间旧列表仍可见，必须在标题旁显式标出忙碌，否则用户会以为已经是最新结果。 */}
            {loading ? (
              <LoaderCircle
                className="size-3.5 animate-spin text-foreground-subtle"
                aria-hidden="true"
              />
            ) : null}
          </p>
          {/* endpoint 是技术路径，按 DESIGN.md 用等宽字体；截断时靠 title 提供完整值。 */}
          <p className="truncate font-mono text-ui-sm text-foreground-subtle" title={endpoint}>
            {endpoint}
          </p>
        </div>
        {/* 窄屏（<400px）三个按钮换行而不是横向溢出；这里不加 shrink-0，
            让按钮组在放不下时能先收缩、再换行。 */}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {selectable.length > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onToggleAll}
              disabled={saving || loading}
            >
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
            // 重新拉取期间列表是上一轮的旧数据，不能拿它提交。
            disabled={saving || loading || selectedCount === 0}
            data-testid={TID_MODEL_PROVIDER_FETCH_REMOTE_CONFIRM}
          >
            {intl.formatMessage(
              { id: "settings.modelProvider.fetchRemoteModels.confirm" },
              { count: selectedCount },
            )}
          </Button>
        </div>
      </div>
      {candidates.length === 0 ? (
        // 远程返回 0 个模型时过去整块面板不渲染，用户点完按钮看不到任何反馈。
        <p className="flex items-center justify-center gap-2 px-3 py-6 text-center text-ui-sm text-foreground-subtle">
          {loading ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : null}
          {intl.formatMessage({
            id: loading
              ? "settings.modelProvider.fetchRemoteModels.loading"
              : "settings.modelProvider.fetchRemoteModels.empty",
          })}
        </p>
      ) : (
        <ul className="max-h-64 overflow-y-auto" aria-label={title}>
          {candidates.map((candidate) => {
            // 重新拉取期间旧列表整块不可操作，避免用户对着即将失效的数据继续勾选。
            const disabled = candidate.alreadyConfigured || saving || loading;
            return (
              <li
                key={candidate.modelId}
                className="flex items-center gap-2 border-b border-input-border px-3 py-1.5 last:border-b-0"
              >
                {/* 复用共享 Checkbox：原生 input 在深色主题下取系统配色，和页面其它勾选控件不一致，
                    也拿不到共享组件的 focus ring（Radix 根节点可 Tab 聚焦、空格切换）。
                    已配置项保持「未勾选 + 禁用」：这个勾选框表达的是「是否加入本次添加」，
                    而不是「本地是否已存在」，勾上会让人误以为它会被重复添加；状态由尾部标签承载。 */}
                <Checkbox
                  checked={!candidate.alreadyConfigured && selected.has(candidate.modelId)}
                  disabled={disabled}
                  onCheckedChange={() => onToggle(candidate.modelId)}
                  aria-label={candidate.modelId}
                />
                {/* modelId 是技术标识，按 DESIGN.md 一律用等宽字体；已配置项靠颜色降级 + 尾部标签区分，
                    不能为了区分而换掉字体角色。 */}
                <span
                  className={
                    candidate.alreadyConfigured
                      ? "min-w-0 flex-1 truncate font-mono text-ui-base text-foreground-subtlest"
                      : "min-w-0 flex-1 truncate font-mono text-ui-base text-foreground"
                  }
                  title={candidate.modelId}
                >
                  {candidate.modelId}
                </span>
                {candidate.displayName ? (
                  <span
                    className="max-w-32 shrink-0 truncate text-ui-sm text-foreground-subtle"
                    title={candidate.displayName}
                  >
                    {candidate.displayName}
                  </span>
                ) : null}
                {candidate.alreadyConfigured ? (
                  // 已配置项用标签承载状态，和导航/列表里的既有 tag 版式一致。
                  <span className="inline-flex h-4 shrink-0 items-center rounded-sm bg-tag px-1 text-ui-xs text-foreground-subtle">
                    {intl.formatMessage({
                      id: "settings.modelProvider.fetchRemoteModels.alreadyConfigured",
                    })}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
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
  // 面板是否打开用独立状态表达：远程返回 0 个模型时列表也是空的，
  // 只看 candidates.length 会把「拉取成功但没有模型」误当成「还没拉过」而不给任何反馈。
  const [remotePanelOpen, setRemotePanelOpen] = useState(false);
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
        // 拉取失败只报错，不清空面板：上一轮结果和用户的勾选仍是有效工作，
        // 为一次失败的网络请求丢掉已选项是更大的损失。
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
      setRemotePanelOpen(true);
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
    setRemotePanelOpen(false);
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
        {/* 窄屏下「拉取模型」「添加模型」并排会超出卡片宽度，允许换行。 */}
        <div className="flex flex-wrap items-center gap-2">
          {onFetchRemoteModels ? (
            <Button
              type="button"
              variant="secondary"
              size="default"
              className="rounded-lg"
              data-testid={TID_MODEL_PROVIDER_FETCH_REMOTE_BUTTON}
              disabled={remoteFetchState === "loading"}
              // 拉取期间把忙碌状态暴露给辅助技术，而不是只靠图标旋转。
              aria-busy={remoteFetchState === "loading"}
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
          className="mb-2 text-ui-sm text-destructive"
          role="alert"
          data-testid={TID_MODEL_PROVIDER_FETCH_REMOTE_ERROR}
        >
          {remoteFetchError}
        </p>
      ) : null}
      {remotePanelOpen ? (
        <RemoteModelPicker
          endpoint={remoteEndpoint}
          candidates={remoteCandidates}
          selected={remoteSelected}
          onToggle={toggleRemoteCandidate}
          onToggleAll={toggleAllRemoteCandidates}
          onCancel={closeRemotePicker}
          onConfirm={() => void confirmRemoteModels()}
          saving={remoteImporting}
          loading={remoteFetchState === "loading"}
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
