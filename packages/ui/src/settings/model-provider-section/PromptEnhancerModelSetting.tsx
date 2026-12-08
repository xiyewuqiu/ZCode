/**
 * 提示词增强专用模型设置。
 *
 * 只写 AppSettings.promptEnhancerModelSelection（null/undefined 都表示跟随当前对话模型），
 * 不创建平行 store；模型目录复用 Host 的 ModelSelectionView，与聊天选择器同源。
 */
import { useCallback, useMemo, useState } from "react";
import { ZCODE_AGENT_PROVIDER } from "@zcode/shared";
import type { IModelSelectionService, ModelSelectionView } from "@zcode/services";
import { ModelConfigSelect, type ModelSelectGroupItem } from "@/ModelConfigSelect.js";
import { Spinner } from "@/components/ui/spinner.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { buildRegistryModelSelectGroups } from "@/lib/modelSelectionGroups.js";
import { decodeCustomModelValue, encodeCustomModelValue } from "@/lib/zcodeCustomModelValue.js";
import { logger } from "@/logger.js";

const FOLLOW_CURRENT_MODEL_VALUE = "__prompt_enhancer_follow_current__";
const MODEL_ITEM_NEVER_LOCKED = () => false;

interface PromptEnhancerModelSelection {
  providerId: string;
  modelId: string;
}

export function PromptEnhancerModelSetting({
  modelSelectionService,
  value,
  onChange,
  disabled = false,
}: {
  modelSelectionService: IModelSelectionService;
  value: PromptEnhancerModelSelection | null | undefined;
  onChange: (selection: PromptEnhancerModelSelection | null) => Promise<void> | void;
  disabled?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const input = useMemo(() => ({ selection: null }), []);
  const read = useModelSelectionServiceView(
    modelSelectionService,
    true,
    "missing-target",
    input,
  );
  const view: ModelSelectionView | null =
    read.state.status === "ready"
      ? read.state.view
      : read.state.status === "loading"
        ? (read.state.catalog ?? null)
        : null;
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  const labels = useMemo(
    () => ({
      apiKeyBadgeLabel: intl.formatMessage({
        id: "settings.modelProvider.connectionMode.apiKeyBadge",
      }),
      codingPlanBadgeLabel: intl.formatMessage({
        id: "settings.modelProvider.connectionMode.codingPlanBadge",
      }),
      startPlanBadgeLabel: intl.formatMessage({
        id: "settings.modelProvider.connectionMode.startPlanBadge",
      }),
      teamPlanBadgeLabel: intl.formatMessage({
        id: "settings.modelProvider.connectionMode.teamPlanBadge",
      }),
      teamPlanFallbackLabel: intl.formatMessage({
        id: "settings.modelProvider.connectionMode.teamPlan",
      }),
    }),
    [intl],
  );
  const modelGroups = useMemo(
    () => (view ? buildRegistryModelSelectGroups(ZCODE_AGENT_PROVIDER, view, labels) : []),
    [labels, view],
  );

  const followCurrentLabel = intl.formatMessage({
    id: "settings.modelProvider.promptEnhancer.followCurrent",
  });
  const title = intl.formatMessage({ id: "settings.modelProvider.promptEnhancer.title" });
  const selectedValue = value
    ? encodeCustomModelValue(value.providerId, value.modelId)
    : FOLLOW_CURRENT_MODEL_VALUE;
  const selectedLabel = value
    ? (modelGroups
        .flatMap((group) => group.items)
        .find((item) => item.value === selectedValue)?.name ?? value.modelId)
    : followCurrentLabel;

  const leadingItems = useMemo<ModelSelectGroupItem[]>(
    () => [
      {
        key: "prompt-enhancer:follow-current",
        value: FOLLOW_CURRENT_MODEL_VALUE,
        name: followCurrentLabel,
      },
    ],
    [followCurrentLabel],
  );

  const persist = useCallback(
    async (next: PromptEnhancerModelSelection | null) => {
      setSaving(true);
      setSaveFailed(false);
      try {
        await onChange(next);
      } catch (cause) {
        setSaveFailed(true);
        logger.warn("[prompt-enhancer] 保存专用模型失败", {
          error: cause instanceof Error ? cause.message : String(cause),
        });
      } finally {
        setSaving(false);
      }
    },
    [onChange],
  );

  const handleValueChange = useCallback(
    (nextValue: string) => {
      if (nextValue === FOLLOW_CURRENT_MODEL_VALUE) {
        void persist(null);
        return;
      }
      const decoded = decodeCustomModelValue(nextValue);
      if (!decoded) return;
      void persist({
        providerId: decoded.providerId,
        modelId: decoded.modelName ?? "",
      });
    },
    [persist],
  );

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3">
        <div className="min-w-0">
          <div className="text-ui-base font-medium text-foreground">{title}</div>
          <div className="text-ui-sm leading-5 text-foreground-subtle">
            {intl.formatMessage({ id: "settings.modelProvider.promptEnhancer.description" })}
          </div>
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <ModelConfigSelect
            modelGroups={modelGroups}
            normalizedValue={selectedValue}
            triggerLabel={selectedLabel}
            triggerTestId="prompt-enhancer-model-trigger"
            showManageModelsAction={false}
            lockReasonMessage=""
            isItemLocked={MODEL_ITEM_NEVER_LOCKED}
            onValueChange={handleValueChange}
            leadingItems={leadingItems}
            disabled={disabled || saving || modelGroups.length === 0}
            tooltipTitle={title}
            contentSide="bottom"
            contentAlign="end"
            focusSelectorOnClose={null}
            labelVisibilityClassName="inline-flex min-w-0"
            triggerClassName="h-8 w-fit max-w-64 min-w-0 justify-between rounded-lg border border-input-border bg-input px-3 py-1.5 text-foreground hover:border-input-border-hover hover:bg-input focus-visible:border-input-border-focused"
            triggerLabelClassName="inline-flex min-w-0 truncate text-left"
          />
          {saving ? <Spinner className="size-3.5" /> : null}
        </div>
      </div>
      {saveFailed ? (
        <p role="status" className="text-ui-sm text-destructive">
          {intl.formatMessage({ id: "settings.modelProvider.promptEnhancer.saveFailed" })}
        </p>
      ) : null}
    </div>
  );
}
