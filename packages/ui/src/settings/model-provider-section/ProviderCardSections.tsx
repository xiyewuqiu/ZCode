/* eslint-disable max-lines -- 模型供应商卡片仍在迁移期集中维护多个紧耦合区块，后续拆分时再移除。 */
import {
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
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
  TID_MODEL_PROVIDER_FETCH_REMOTE_ERROR,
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
import {
  RemoteModelPicker,
  type RemoteModelCandidate,
} from "./RemoteModelPicker.js";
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

/**
 * 候选超过这个数量时不再默认全选。
 *
 * 各家自己的网关通常只返回个位数到几十个模型，全选是合理默认；
 * 但 openrouter 这类聚合商有三百多个，默认全选会把用户从没听过的模型
 * 一次性塞进配置——列表变长、选择失去意义。超过这条线让用户自己挑。
 */
const AUTO_SELECT_LIMIT = 30;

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
  onAddModels,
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
  /**
   * 批量添加：从远程列表一次勾选多个模型时用它而不是循环调用 onAddModel。
   * 逐个添加会让每次添加都触发一次完整 Registry 重建。
   */
  onAddModels?: (modelIds: readonly string[]) => void | Promise<void>;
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
  const [remoteOperation, setRemoteOperation] = useState<"idle" | "loading" | "importing">("idle");
  const [remoteFetchError, setRemoteFetchError] = useState<string | null>(null);
  const [remoteEndpoint, setRemoteEndpoint] = useState("");
  // null 表示关闭；空数组表示拉取成功但没有候选。
  const [remoteEntries, setRemoteEntries] = useState<
    Omit<RemoteModelCandidate, "alreadyConfigured">[] | null
  >(null);
  const [remoteSelected, setRemoteSelected] = useState<ReadonlySet<string>>(new Set());
  const canFetchRemoteModels = onFetchRemoteModels !== undefined;
  const inFlight = useRef<{ configuredIds: ReadonlySet<string> } | null>(null);

  // 修复原因（2026-12-28）：拉取期间仍可手动添加模型。已配置标记只从最新成员派生，
  // 请求仅引用同一份成员投影，以返回时的可选数量决定默认勾选，不冻结点击时的列表。
  const configuredIds = useMemo(() => new Set(models.map((model) => model.modelId)), [models]);
  const remoteCandidates = useMemo(
    () => (remoteEntries ?? []).map((entry) => ({
      ...entry,
      alreadyConfigured: configuredIds.has(entry.modelId),
    })),
    [configuredIds, remoteEntries],
  );
  useLayoutEffect(() => {
    if (inFlight.current) inFlight.current.configuredIds = configuredIds;
    setRemoteSelected((current) => {
      if (!current.size || !models.some((model) => current.has(model.modelId))) return current;
      const next = new Set(current);
      for (const id of configuredIds) next.delete(id);
      return next;
    });
  }, [configuredIds, models]);

  // 修复原因（2026-12-28）：刷新时可以关闭已有预览；旧请求不能重开面板、覆盖错误，
  // 也不能在 finally 里解除后续操作的忙碌状态。供应商切换由父级 providerId key 卸载。
  const closeRemotePicker = useCallback(() => {
    inFlight.current = null;
    setRemoteOperation("idle");
    setRemoteEntries(null);
    setRemoteSelected(new Set());
    setRemoteEndpoint("");
    setRemoteFetchError(null);
  }, []);
  useLayoutEffect(() => {
    if (!canFetchRemoteModels) closeRemotePicker();
    return () => {
      inFlight.current = null;
    };
  }, [canFetchRemoteModels, closeRemotePicker]);

  const handleFetchRemoteModels = useCallback(async () => {
    if (!onFetchRemoteModels || inFlight.current) return;
    const request = { configuredIds };
    inFlight.current = request;
    setRemoteOperation("loading");
    setRemoteFetchError(null);
    try {
      const result = await onFetchRemoteModels();
      if (inFlight.current !== request) return;
      if (!result.success) {
        // 拉取失败只报错，不清空面板：上一轮结果和用户的勾选仍是有效工作，
        // 为一次失败的网络请求丢掉已选项是更大的损失。
        setRemoteFetchError(result.error.message);
        return;
      }
      const candidates = result.models.map((entry) => ({
        modelId: entry.modelId,
        displayName: entry.displayName,
        ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
        ...(entry.supportsImage !== undefined ? { supportsImage: entry.supportsImage } : {}),
      }));
      setRemoteEndpoint(result.endpoint);
      setRemoteEntries(candidates);
      // 默认勾选策略随候选规模变化：
      //
      // 候选少（拉的是某家自己的网关）时，全选是新模型最可能的意图；
      // 候选多（openrouter 这类聚合商动辄三百多个）时，全选等于把用户从没听过
      // 的模型全塞进配置——那既拖慢列表也让「用不用这个模型」这件事失去意义。
      // 这种情况默认不选，让用户用搜索自己挑。
      const newCandidates = candidates.filter((item) => !request.configuredIds.has(item.modelId));
      setRemoteSelected(
        newCandidates.length > AUTO_SELECT_LIMIT
          ? new Set()
          : new Set(newCandidates.map((item) => item.modelId)),
      );
    } catch (error) {
      if (inFlight.current !== request) return;
      setRemoteFetchError(error instanceof Error ? error.message : String(error));
    } finally {
      if (inFlight.current === request) {
        inFlight.current = null;
        setRemoteOperation("idle");
      }
    }
  }, [configuredIds, onFetchRemoteModels]);

  const toggleRemoteCandidate = useCallback((modelId: string) => {
    setRemoteSelected((current) => {
      const next = new Set(current);
      if (next.has(modelId)) next.delete(modelId);
      else next.add(modelId);
      return next;
    });
  }, []);

  // 全选只作用于调用方传入的范围（当前筛选结果）：用户搜索后点全选，
  // 意图是「就这些」，不是「把没显示出来的也选中」。
  const toggleAllRemoteCandidates = useCallback((modelIds: readonly string[]) => {
    setRemoteSelected((current) => {
      const allSelected = modelIds.length > 0 && modelIds.every((modelId) => current.has(modelId));
      if (allSelected) {
        const next = new Set(current);
        for (const modelId of modelIds) next.delete(modelId);
        return next;
      }
      return new Set([...current, ...modelIds]);
    });
  }, []);

  const confirmRemoteModels = useCallback(async () => {
    if (!canFetchRemoteModels || inFlight.current) return;
    const targets = remoteCandidates.filter(
      (item) => !item.alreadyConfigured && remoteSelected.has(item.modelId),
    );
    if (targets.length === 0) {
      closeRemotePicker();
      return;
    }
    const request = { configuredIds };
    inFlight.current = request;
    setRemoteOperation("importing");
    try {
      // 批量入口优先：一次事务写完所有选中项。逐个添加会让每个模型都触发一次
      // 完整 Registry 重建——远程列表常有几十个模型，串行添加就是几十次重建，
      // 用户看到的是「点完确认后界面卡住十几秒」。
      if (onAddModels) {
        try {
          await onAddModels(targets.map((target) => target.modelId));
          if (inFlight.current === request) closeRemotePicker();
          return;
        } catch {
          // 批量写入失败时退回逐个模式，让每个模型各自承担错误定位，
          // 用户能看清到底哪个没加进去，而不是整批静默失败。
        }
      }
      // 逐个添加：不重复添加已由 Host 发布的成员，离开原卡片后也不再发起补写。
      const failed: string[] = [];
      for (const target of targets) {
        if (inFlight.current !== request) return;
        if (request.configuredIds.has(target.modelId)) continue;
        try {
          await onAddModel({ ...createEmptyModel(), modelId: target.modelId });
        } catch {
          failed.push(target.modelId);
        }
      }
      if (inFlight.current !== request) return;
      // 修复原因（2026-12-28）：后续添加期间 Host 可能已确认早先的失败项，不能再次选中或提示重试。
      const retryIds = failed.filter((id) => !request.configuredIds.has(id));
      if (retryIds.length > 0) {
        setRemoteFetchError(
          intl.formatMessage(
            { id: "settings.modelProvider.fetchRemoteModels.partialFailure" },
            { models: retryIds.join(", ") },
          ),
        );
        // 失败的留在列表里让用户重试，成功的不再显示。
        const retry = new Set(retryIds);
        setRemoteEntries((current) =>
          current?.filter((item) => retry.has(item.modelId) || configuredIds.has(item.modelId)) ?? null,
        );
        setRemoteSelected(retry);
      } else {
        closeRemotePicker();
      }
    } finally {
      if (inFlight.current === request) {
        inFlight.current = null;
        setRemoteOperation("idle");
      }
    }
  }, [
    canFetchRemoteModels,
    closeRemotePicker,
    configuredIds,
    intl,
    onAddModel,
    onAddModels,
    remoteCandidates,
    remoteSelected,
  ]);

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
              disabled={remoteOperation !== "idle"}
              // 拉取期间把忙碌状态暴露给辅助技术，而不是只靠图标旋转。
              aria-busy={remoteOperation === "loading"}
              onClick={() => void handleFetchRemoteModels()}
            >
              {remoteOperation === "loading" ? (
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
      {canFetchRemoteModels && remoteEntries !== null ? (
        <RemoteModelPicker
          endpoint={remoteEndpoint}
          candidates={remoteCandidates}
          selected={remoteSelected}
          onToggle={toggleRemoteCandidate}
          onToggleAll={toggleAllRemoteCandidates}
          onCancel={closeRemotePicker}
          onConfirm={() => void confirmRemoteModels()}
          saving={remoteOperation === "importing"}
          loading={remoteOperation === "loading"}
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
        <div className="mt-1 flex min-h-12 items-center justify-start gap-2 rounded-lg border border-dashed border-border px-4 py-2 text-left text-ui-base text-foreground-subtle">
          <InfoIcon className="size-4 shrink-0" aria-hidden="true" />
          {/*
            空列表的含义必须说清楚：过去只有一句「当前没有配置模型」，用户不知道
            这是自己删空了、还是供应商坏了。而「成员为空的供应商不进入 Registry」
            这个事实会让「拉取模型」显得像坏掉——所以这里直接给出两条可行下一步。
          */}
          {onFetchRemoteModels
            ? intl.formatMessage({ id: "settings.modelProvider.modelsEmptyAction" })
            : intl.formatMessage({ id: "settings.modelProvider.modelsEmpty" })}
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
