/**
 * 语义向量（Embedding）与 Cross-Encoder 精排（/v1/rerank）端点配置卡片。
 * API Key 仅经 ICredentialService 加密写入凭据库，settings.json 只持久化连接参数。
 */
import { useEffect, useState } from "react";
import {
  CONTEXT_EMBEDDING_API_KEY_CREDENTIAL_KEY,
  CONTEXT_RERANK_API_KEY_CREDENTIAL_KEY,
  type ContextEmbeddingProviderKind,
  type ContextEmbeddingSettings,
  type ContextEmbeddingTestResult,
  type ContextRerankSettings,
  type ContextRerankTestResult,
} from "@zcode/shared";
import type { ContextServicePort, CredentialServicePort } from "./contract.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Spinner } from "@/components/ui/spinner.js";
import { Switch } from "@/components/ui/switch.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { useSettingsSearchTarget, type SettingsSearchId } from "@/settings-search/contract.js";

const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
const DEFAULT_OLLAMA_MODEL = "nomic-embed-text";
const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_OPENAI_MODEL = "text-embedding-3-small";
const DEFAULT_RERANK_MODEL = "bge-rr-v2-m3";
const CLIENT_TEST_TIMEOUT_MS = 22_000;

function defaultEmbeddingForProvider(provider: ContextEmbeddingProviderKind): {
  baseUrl: string;
  model: string;
} {
  return provider === "ollama"
    ? { baseUrl: DEFAULT_OLLAMA_BASE_URL, model: DEFAULT_OLLAMA_MODEL }
    : { baseUrl: DEFAULT_OPENAI_BASE_URL, model: DEFAULT_OPENAI_MODEL };
}

const CONTEXT_ENDPOINT_STATIC = {
  embedding: {
    i18nPrefix: "settings.modelProvider.contextEmbedding",
    testIdPrefix: "context-embedding",
    credentialKey: CONTEXT_EMBEDDING_API_KEY_CREDENTIAL_KEY,
    logScope: "[context-embedding]",
    logErrorMessage: "保存语义向量配置失败",
    minNumber: 32,
    maxNumber: 16_384,
    numberLabelId: "settings.modelProvider.contextEmbedding.dimensions",
    numberPlaceholderId: "settings.modelProvider.contextEmbedding.dimensionsAuto",
  },
  rerank: {
    i18nPrefix: "settings.modelProvider.contextRerank",
    testIdPrefix: "context-rerank",
    credentialKey: CONTEXT_RERANK_API_KEY_CREDENTIAL_KEY,
    logScope: "[context-rerank]",
    logErrorMessage: "保存交叉精排配置失败",
    minNumber: 1,
    maxNumber: 100,
    numberLabelId: "settings.modelProvider.contextRerank.topN",
    numberPlaceholderId: "settings.modelProvider.contextRerank.topNAuto",
  },
} as const;

type EndpointTestResult = ContextEmbeddingTestResult & ContextRerankTestResult;

function ContextField({
  label,
  className,
  labelRight,
  children,
}: {
  label: string;
  className?: string;
  labelRight?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className={`flex flex-col gap-1.5 ${className ?? ""}`.trim()}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-ui-xs font-medium text-foreground-subtle">{label}</span>
        {labelRight}
      </div>
      {children}
    </div>
  );
}

interface ContextEndpointSectionProps<TSettings extends { updatedAt?: number }> {
  kind: "embedding" | "rerank";
  searchId?: SettingsSearchId;
  credentialService: CredentialServicePort;
  onSaveSettings: (next: TSettings) => Promise<void> | void;
  onTestConnection?: (candidate: TSettings, apiKey?: string) => Promise<EndpointTestResult>;
  hasPersistedValue: boolean;
  initialEnabled: boolean;
  initialBaseUrl: string;
  initialModel: string;
  initialNumberText: string;
  baseUrlPlaceholder: string;
  copyBaseUrl?: string;
  modelPlaceholder: string;
  apiKeyDisabled?: boolean;
  saveApiKey?: boolean;
  disabled: boolean;
  onDraftBaseUrlChange?: (url: string) => void;
  buildSettings: (base: {
    enabled: boolean;
    baseUrl: string;
    model: string;
    parsedNumber?: number;
    updatedAt: number;
  }) => TSettings;
  renderLeadingField?: (controls: {
    t: (id: string) => string;
    busy: boolean;
    baseUrl: string;
    model: string;
    setBaseUrl: (value: string) => void;
    setModel: (value: string) => void;
    clearStatus: () => void;
  }) => React.ReactNode;
  apiKeyHeaderRight?: (
    t: (id: string) => string,
    persistWithSaveKey: (overrideSaveKey?: boolean) => void,
    busy: boolean,
  ) => React.ReactNode;
  renderFooter?: (
    t: (id: string) => string,
    persistNow: (overrideEnabled?: boolean) => void,
    busy: boolean,
  ) => React.ReactNode;
}

function ContextEndpointCard<TSettings extends { updatedAt?: number }>(
  props: ContextEndpointSectionProps<TSettings>,
) {
  const { intl } = useZCodeIntl();
  const t = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
  const { ref, highlighted } = useSettingsSearchTarget(props.searchId);
  const meta = CONTEXT_ENDPOINT_STATIC[props.kind];
  const {
    i18nPrefix,
    testIdPrefix,
    credentialKey,
    logScope,
    logErrorMessage,
    minNumber,
    maxNumber,
  } = meta;
  const {
    credentialService,
    onSaveSettings,
    onTestConnection,
    hasPersistedValue,
    initialEnabled,
    initialBaseUrl,
    initialModel,
    initialNumberText,
    buildSettings,
    saveApiKey = true,
    apiKeyDisabled = false,
    onDraftBaseUrlChange,
  } = props;

  const savedMessageId = `${i18nPrefix}.saved`;
  const saveFailedMessageId = `${i18nPrefix}.saveFailed`;
  const [enabled, setEnabled] = useState(initialEnabled);
  const [baseUrl, setBaseUrl] = useState(initialBaseUrl);
  const [model, setModel] = useState(initialModel);
  const [numberText, setNumberText] = useState(initialNumberText);
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [hasSavedApiKey, setHasSavedApiKey] = useState(false);
  const [userEditedUrl, setUserEditedUrl] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [testResult, setTestResult] = useState<EndpointTestResult | null>(null);

  useEffect(() => {
    if (!hasPersistedValue) {
      if (!userEditedUrl) setBaseUrl(initialBaseUrl);
      return;
    }
    setUserEditedUrl(false);
    setEnabled(initialEnabled);
    setBaseUrl(initialBaseUrl);
    setModel(initialModel);
    setNumberText(initialNumberText);
  }, [
    hasPersistedValue,
    initialBaseUrl,
    initialEnabled,
    initialModel,
    initialNumberText,
    userEditedUrl,
  ]);

  useEffect(() => {
    let active = true;
    void credentialService
      .load(credentialKey)
      .then((stored) => {
        if (active) setHasSavedApiKey(Boolean(stored && stored.trim().length > 0));
      })
      .catch(() => {
        if (active) setHasSavedApiKey(false);
      });
    return () => {
      active = false;
    };
  }, [credentialKey, credentialService]);

  const updateBaseUrl = (nextUrl: string) => {
    setUserEditedUrl(true);
    setBaseUrl(nextUrl);
    onDraftBaseUrlChange?.(nextUrl);
  };

  const parseCandidate = (nextEnabled: boolean): TSettings | null => {
    const trimmedUrl = baseUrl.trim();
    const trimmedModel = model.trim();
    if (!trimmedUrl || !trimmedModel || !/^https?:\/\//i.test(trimmedUrl)) return null;
    const rawNum = numberText.trim();
    let parsedNumber: number | undefined;
    if (rawNum.length > 0) {
      const parsed = Number(rawNum);
      if (!Number.isInteger(parsed) || parsed < minNumber || parsed > maxNumber) return null;
      parsedNumber = parsed;
    }
    return buildSettings({
      enabled: nextEnabled,
      baseUrl: trimmedUrl,
      model: trimmedModel,
      parsedNumber,
      updatedAt: Date.now(),
    });
  };

  const persistCandidate = async (nextEnabled: boolean, shouldSaveKey = saveApiKey) => {
    const candidate = parseCandidate(nextEnabled);
    if (!candidate) {
      setFeedback({ kind: "error", text: intl.formatMessage({ id: saveFailedMessageId }) });
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const trimmedKey = apiKeyDraft.trim();
      if (shouldSaveKey && trimmedKey.length > 0) {
        await credentialService.save(credentialKey, trimmedKey);
        setHasSavedApiKey(true);
        setApiKeyDraft("");
      }
      await onSaveSettings(candidate);
      setEnabled(nextEnabled);
      setFeedback({ kind: "ok", text: intl.formatMessage({ id: savedMessageId }) });
    } catch (cause) {
      setFeedback({ kind: "error", text: intl.formatMessage({ id: saveFailedMessageId }) });
      logger.warn(`${logScope} ${logErrorMessage}`, {
        error: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleClearKey = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      await credentialService.delete(credentialKey);
      setHasSavedApiKey(false);
      setApiKeyDraft("");
      const candidate = hasPersistedValue ? parseCandidate(enabled) : null;
      if (candidate) await onSaveSettings(candidate);
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    const candidate = parseCandidate(true);
    if (!candidate || !onTestConnection) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        error: intl.formatMessage({ id: saveFailedMessageId }),
      });
      return;
    }
    setTesting(true);
    setTestResult(null);
    let timeoutId: number | undefined;
    try {
      const key = apiKeyDisabled ? undefined : apiKeyDraft.trim() || undefined;
      const result = await Promise.race([
        onTestConnection(candidate, key),
        new Promise<EndpointTestResult>((_, reject) => {
          timeoutId = window.setTimeout(() => {
            reject(new Error(t("settings.contextEngine.testTimeout")));
          }, CLIENT_TEST_TIMEOUT_MS);
        }),
      ]);
      setTestResult(result);
    } catch (cause) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      setTesting(false);
    }
  };

  const busy = props.disabled || saving;
  const enabledText = t(`${i18nPrefix}.enabled`);
  const copyUrl = props.copyBaseUrl?.trim();
  const showCopyUrl = Boolean(copyUrl && copyUrl !== baseUrl.trim());
  const testStatus = testResult
    ? {
        ok: testResult.ok,
        text: testResult.ok
          ? props.kind === "embedding"
            ? t("settings.modelProvider.contextEmbedding.testSuccess", {
                dimensions: testResult.dimensions ?? 0,
                latencyMs: testResult.latencyMs,
              })
            : t("settings.modelProvider.contextRerank.testSuccess", {
                topScore: testResult.topScore ?? 0,
                latencyMs: testResult.latencyMs,
              })
          : t("settings.modelProvider.contextEmbedding.testFailure", {
              error: testResult.error ?? "unknown error",
            }),
      }
    : null;

  return (
    <div
      ref={ref}
      tabIndex={props.searchId ? -1 : undefined}
      data-settings-search-id={props.searchId}
      data-settings-search-highlighted={highlighted || undefined}
      className={`flex flex-col gap-4 rounded-xl border border-border bg-card px-4 py-4 ${
        highlighted ? "bg-accent ring-1 ring-inset ring-input-border-focused" : ""
      }`.trim()}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-ui-base font-medium text-foreground">{t(`${i18nPrefix}.title`)}</span>
            <span
              className={`inline-flex items-center rounded-full px-2 py-0.5 text-ui-xs font-medium ${
                enabled
                  ? "bg-emerald-500/12 text-emerald-500"
                  : "bg-surface text-foreground-subtle"
              }`}
            >
              {t(
                enabled
                  ? "settings.contextEngine.statusActive"
                  : "settings.contextEngine.statusInactive",
              )}
            </span>
          </div>
          <div className="mt-1 text-ui-sm leading-5 text-foreground-subtle">
            {t(`${i18nPrefix}.description`)}
          </div>
        </div>
        <div className="flex items-center gap-2 pt-0.5">
          <span className="text-ui-sm text-foreground-subtle">{enabledText}</span>
          <Switch
            checked={enabled}
            onCheckedChange={(checked) => {
              setEnabled(checked);
              if (hasPersistedValue || checked) void persistCandidate(checked);
            }}
            disabled={busy}
            aria-label={enabledText}
            data-testid={`${testIdPrefix}-enabled-switch`}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-12">
        {props.renderLeadingField?.({
          t,
          busy,
          baseUrl,
          model,
          setBaseUrl: updateBaseUrl,
          setModel,
          clearStatus: () => {
            setTestResult(null);
            setFeedback(null);
          },
        })}
        <ContextField
          label={t(`${i18nPrefix}.baseUrl`)}
          className={props.kind === "embedding" ? "lg:col-span-5" : "lg:col-span-6"}
          labelRight={
            showCopyUrl && copyUrl ? (
              <button
                type="button"
                className="text-ui-xs text-icon-blue hover:underline"
                onClick={() => updateBaseUrl(copyUrl)}
                disabled={busy}
              >
                {t("settings.modelProvider.contextRerank.copyEmbeddingUrl")}
              </button>
            ) : null
          }
        >
          <Input
            className="h-8 text-ui-sm"
            value={baseUrl}
            onChange={(e) => updateBaseUrl(e.target.value)}
            placeholder={props.baseUrlPlaceholder}
            disabled={busy}
            data-testid={`${testIdPrefix}-base-url-input`}
          />
        </ContextField>
        <ContextField
          label={t(`${i18nPrefix}.model`)}
          className={props.kind === "embedding" ? "lg:col-span-4" : "lg:col-span-4"}
        >
          <Input
            className="h-8 text-ui-sm"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder={props.modelPlaceholder}
            disabled={busy}
            data-testid={`${testIdPrefix}-model-input`}
          />
        </ContextField>
        <ContextField
          label={t(meta.numberLabelId)}
          className={props.kind === "embedding" ? "lg:col-span-3" : "lg:col-span-2"}
        >
          <Input
            className="h-8 text-ui-sm"
            value={numberText}
            onChange={(e) => setNumberText(e.target.value.replace(/[^\d]/g, ""))}
            placeholder={t(meta.numberPlaceholderId)}
            disabled={busy}
          />
        </ContextField>
        <ContextField
          label={t(`${i18nPrefix}.apiKey`)}
          className={props.kind === "embedding" ? "sm:col-span-2 lg:col-span-9" : "sm:col-span-2 lg:col-span-12"}
          labelRight={props.apiKeyHeaderRight?.(
            t,
            (overrideKey) => {
              if (hasPersistedValue || enabled) {
                void persistCandidate(enabled, overrideKey ?? saveApiKey);
              }
            },
            busy,
          )}
        >
          <div className="flex items-center gap-1.5">
            <Input
              type="password"
              className="h-8 text-ui-sm"
              value={apiKeyDisabled ? "" : apiKeyDraft}
              onChange={(e) => setApiKeyDraft(e.target.value)}
              placeholder={t(
                apiKeyDisabled
                  ? "settings.modelProvider.contextRerank.useEmbeddingKeyPlaceholder"
                  : hasSavedApiKey
                    ? "settings.modelProvider.contextEmbedding.apiKeySavedPlaceholder"
                    : "settings.modelProvider.contextEmbedding.apiKeyEmptyPlaceholder",
              )}
              disabled={busy || apiKeyDisabled}
              data-testid={`${testIdPrefix}-api-key-input`}
            />
            {!apiKeyDisabled && hasSavedApiKey ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 shrink-0 text-ui-xs"
                onClick={() => void handleClearKey()}
                disabled={busy}
              >
                {t("settings.modelProvider.contextEmbedding.clearKey")}
              </Button>
            ) : null}
          </div>
        </ContextField>
      </div>

      {props.renderFooter?.(
        t,
        (nextEnabled) => {
          if (hasPersistedValue || enabled) void persistCandidate(nextEnabled ?? enabled);
        },
        busy,
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-3">
        <div className="min-w-0 flex-1">
          {testStatus ? (
            <p
              role="status"
              className={`text-ui-sm ${testStatus.ok ? "text-emerald-500" : "text-destructive"}`}
            >
              {testStatus.text}
            </p>
          ) : feedback ? (
            <p
              role="status"
              className={`text-ui-sm ${feedback.kind === "ok" ? "text-emerald-500" : "text-destructive"}`}
            >
              {feedback.text}
            </p>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 text-ui-xs"
            onClick={() => void handleTest()}
            disabled={busy || testing}
            data-testid={`${testIdPrefix}-test-button`}
          >
            {testing ? <Spinner className="mr-1.5 size-3" /> : null}
            {t(
              testing
                ? "settings.modelProvider.contextEmbedding.testing"
                : "settings.modelProvider.contextEmbedding.test",
            )}
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-8 text-ui-xs"
            onClick={() => void persistCandidate(true)}
            disabled={busy}
            data-testid={`${testIdPrefix}-save-button`}
          >
            {saving ? <Spinner className="mr-1.5 size-3" /> : null}
            {t(
              enabled
                ? "settings.contextEngine.saveConfig"
                : "settings.contextEngine.enableAndSave",
            )}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function ContextEmbeddingCard({
  value,
  credentialService,
  contextService,
  onSaveSettings,
  onDraftBaseUrlChange,
  disabled = false,
}: {
  value: ContextEmbeddingSettings | null | undefined;
  credentialService: CredentialServicePort;
  contextService: ContextServicePort;
  onSaveSettings: (next: ContextEmbeddingSettings) => Promise<void> | void;
  onDraftBaseUrlChange?: (url: string) => void;
  disabled?: boolean;
}) {
  const initialProvider: ContextEmbeddingProviderKind = value?.provider ?? "openai-compatible";
  const initialDefaults = defaultEmbeddingForProvider(initialProvider);
  const [provider, setProvider] = useState<ContextEmbeddingProviderKind>(initialProvider);
  const [contextualSummaries, setContextualSummaries] = useState<boolean>(
    value?.contextualSummaries ?? true,
  );
  useEffect(() => {
    if (!value) return;
    setProvider(value.provider);
    setContextualSummaries(value.contextualSummaries ?? true);
  }, [value]);

  return (
    <ContextEndpointCard<ContextEmbeddingSettings>
      kind="embedding"
      searchId="settings.modelProvider.contextEmbedding.title"
      credentialService={credentialService}
      onSaveSettings={onSaveSettings}
      onTestConnection={(candidate, key) => contextService.testEmbeddingConnection!(candidate, key)}
      onDraftBaseUrlChange={onDraftBaseUrlChange}
      hasPersistedValue={Boolean(value)}
      initialEnabled={value?.enabled ?? false}
      initialBaseUrl={value?.baseUrl ?? initialDefaults.baseUrl}
      initialModel={value?.model ?? initialDefaults.model}
      initialNumberText={value?.dimensions ? String(value.dimensions) : ""}
      baseUrlPlaceholder={provider === "ollama" ? DEFAULT_OLLAMA_BASE_URL : DEFAULT_OPENAI_BASE_URL}
      modelPlaceholder={provider === "ollama" ? DEFAULT_OLLAMA_MODEL : DEFAULT_OPENAI_MODEL}
      disabled={disabled}
      buildSettings={(base) => ({
        enabled: base.enabled,
        provider,
        baseUrl: base.baseUrl,
        model: base.model,
        ...(base.parsedNumber !== undefined ? { dimensions: base.parsedNumber } : {}),
        contextualSummaries,
        updatedAt: base.updatedAt,
      })}
      renderLeadingField={({ t, busy, baseUrl, model, setBaseUrl, setModel, clearStatus }) => (
        <ContextField label={t("settings.modelProvider.contextEmbedding.provider")} className="lg:col-span-3">
          <Select
            value={provider}
            onValueChange={(nextRaw) => {
              const nextProvider: ContextEmbeddingProviderKind =
                nextRaw === "ollama" ? "ollama" : "openai-compatible";
              const prevDefaults = defaultEmbeddingForProvider(provider);
              const nextDefaults = defaultEmbeddingForProvider(nextProvider);
              setProvider(nextProvider);
              if (!baseUrl.trim() || baseUrl.trim() === prevDefaults.baseUrl) {
                setBaseUrl(nextDefaults.baseUrl);
              }
              if (!model.trim() || model.trim() === prevDefaults.model) {
                setModel(nextDefaults.model);
              }
              clearStatus();
            }}
            disabled={busy}
          >
            <SelectTrigger
              className="h-8 text-ui-sm"
              data-testid="context-embedding-provider-select"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="openai-compatible">
                {t("settings.modelProvider.contextEmbedding.provider.openai")}
              </SelectItem>
              <SelectItem value="ollama">
                {t("settings.modelProvider.contextEmbedding.provider.ollama")}
              </SelectItem>
            </SelectContent>
          </Select>
        </ContextField>
      )}
      renderFooter={(t, persistNow, busy) => (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-3">
          <div className="min-w-0 flex-1">
            <div className="text-ui-sm font-medium text-foreground">
              {t("settings.modelProvider.contextEmbedding.contextualSummaries")}
            </div>
            <div className="text-ui-xs leading-4 text-foreground-subtle">
              {t("settings.modelProvider.contextEmbedding.contextualSummariesHint")}
            </div>
          </div>
          <Switch
            checked={contextualSummaries}
            onCheckedChange={(checked) => {
              setContextualSummaries(checked);
              persistNow();
            }}
            disabled={busy}
            aria-label={t("settings.modelProvider.contextEmbedding.contextualSummaries")}
            data-testid="context-embedding-contextual-switch"
          />
        </div>
      )}
    />
  );
}

export function ContextRerankCard({
  value,
  embeddingSettings,
  embeddingDraftUrl,
  credentialService,
  contextService,
  onSaveSettings,
  disabled = false,
}: {
  value: ContextRerankSettings | null | undefined;
  embeddingSettings?: ContextEmbeddingSettings | null;
  embeddingDraftUrl?: string;
  credentialService: CredentialServicePort;
  contextService: ContextServicePort;
  onSaveSettings: (next: ContextRerankSettings) => Promise<void> | void;
  disabled?: boolean;
}) {
  const [useEmbeddingApiKey, setUseEmbeddingApiKey] = useState<boolean>(
    value?.useEmbeddingApiKey ?? true,
  );
  useEffect(() => {
    if (value) setUseEmbeddingApiKey(value.useEmbeddingApiKey ?? true);
  }, [value]);

  const effectiveCopyUrl =
    embeddingDraftUrl?.trim() || embeddingSettings?.baseUrl || undefined;

  return (
    <ContextEndpointCard<ContextRerankSettings>
      kind="rerank"
      searchId="settings.modelProvider.contextRerank.title"
      credentialService={credentialService}
      onSaveSettings={onSaveSettings}
      onTestConnection={(candidate, key) => contextService.testRerankConnection!(candidate, key)}
      hasPersistedValue={Boolean(value)}
      initialEnabled={value?.enabled ?? false}
      initialBaseUrl={
        value?.baseUrl ??
        embeddingSettings?.baseUrl ??
        embeddingDraftUrl?.trim() ??
        DEFAULT_OPENAI_BASE_URL
      }
      initialModel={value?.model ?? DEFAULT_RERANK_MODEL}
      initialNumberText={value?.topN ? String(value.topN) : ""}
      baseUrlPlaceholder={DEFAULT_OPENAI_BASE_URL}
      copyBaseUrl={effectiveCopyUrl}
      modelPlaceholder={DEFAULT_RERANK_MODEL}
      apiKeyDisabled={useEmbeddingApiKey}
      saveApiKey={!useEmbeddingApiKey}
      disabled={disabled}
      buildSettings={(base) => ({
        enabled: base.enabled,
        baseUrl: base.baseUrl,
        model: base.model,
        ...(base.parsedNumber !== undefined ? { topN: base.parsedNumber } : {}),
        useEmbeddingApiKey,
        updatedAt: base.updatedAt,
      })}
      apiKeyHeaderRight={(t, persistWithSaveKey, busy) => (
        <label className="flex cursor-pointer items-center gap-1.5 text-ui-xs text-foreground-subtle">
          <Switch
            checked={useEmbeddingApiKey}
            onCheckedChange={(checked) => {
              setUseEmbeddingApiKey(checked);
              persistWithSaveKey(!checked);
            }}
            disabled={busy}
            data-testid="context-rerank-reuse-key-switch"
          />
          <span>{t("settings.modelProvider.contextRerank.useEmbeddingKey")}</span>
        </label>
      )}
    />
  );
}
