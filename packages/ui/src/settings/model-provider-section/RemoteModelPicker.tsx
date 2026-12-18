import { useMemo, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { TID_MODEL_PROVIDER_FETCH_REMOTE_CONFIRM, TID_MODEL_PROVIDER_FETCH_REMOTE_PANEL } from "@zcode/shared/test-ids";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * 远程模型拉取面板：预览 + 勾选 + 交回调用方的既有保存链路。
 *
 * 从 ProviderCardSections 抽出来独立成文件，有两个实际理由：
 * 1. 它能被浏览器验收单独渲染（真实组件 + 真实样式），不必先把整张供应商卡片
 *    连同 Provider/Service 上下文一起搭起来；
 * 2. ProviderCardSections 已经超千行，这块自身闭合（只依赖 candidates/selected
 *    和几个回调），留下来只会继续膨胀。
 */

/** 远程模型列表里的一个候选项。 */
export interface RemoteModelCandidate {
  modelId: string;
  displayName?: string;
  /** 该模型已在本地配置中，不再重复添加，列表里作为「已配置」展示。 */
  alreadyConfigured: boolean;
  /**
   * 该模型的上下文窗口（来自 models.dev 能力目录，未知时缺席）。
   *
   * 为什么放进候选列表：用户在这一屏的核心决策是「这几个模型该加哪个」，
   * 而上下文窗口是最主要的判据。不给任何信号，等于让人靠模型名字猜。
   */
  contextWindow?: number;
  /** 是否支持图片输入；未知时缺席（不是 false）。 */
  supportsImage?: boolean;
}

/** 远程模型预览与勾选面板：只负责呈现与选择，写入由调用方的既有保存链路完成。 */
export function RemoteModelPicker({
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
  onToggleAll: (modelIds: readonly string[]) => void;
  onCancel: () => void;
  onConfirm: () => void;
  saving: boolean;
  /** 再次拉取进行中：列表是上一轮结果，必须显式提示而不是让人误以为已是最新。 */
  loading: boolean;
}) {
  const { intl } = useZCodeIntl();
  const title = intl.formatMessage({ id: "settings.modelProvider.fetchRemoteModels.title" });

  // 搜索是这一屏最要紧的可用性改造：openrouter 一次能返回 70+ 个模型，
  // 只给一个 64px 高的滚动列表，用户只能靠肉眼扫。按 id 与显示名同时匹配，
  // 因为用户记的往往是"哪个便宜的那个"这种显示名，不是规范 id。
  const [query, setQuery] = useState("");
  const normalizedQuery = query.trim().toLowerCase();

  /**
   * 一次遍历算出筛选结果与计数。
   *
   * 之前每敲一个字符就要跑四遍全量 filter（可选项、已选数、可见可选项、可见已选数），
   * openrouter 那种 340 个候选的列表每次按键就是 1300+ 次回调。这里合并成一遍，
   * 并用 useMemo 让「selection 变化」和「搜索词变化」各自只付一次。
   */
  const { visibleCandidates, selectable, selectedCount, allVisibleSelected } =
    useMemo(() => {
      const visible: RemoteModelCandidate[] = [];
      let totalSelectable = 0;
      let totalSelected = 0;
      let visibleSelectableCount = 0;
      let visibleSelected = 0;
      for (const candidate of candidates) {
        const matches =
          normalizedQuery === "" ||
          candidate.modelId.toLowerCase().includes(normalizedQuery) ||
          (candidate.displayName?.toLowerCase().includes(normalizedQuery) ?? false);
        const isSelectable = !candidate.alreadyConfigured;
        if (isSelectable) {
          totalSelectable += 1;
          if (selected.has(candidate.modelId)) totalSelected += 1;
        }
        if (!matches) continue;
        visible.push(candidate);
        if (isSelectable) {
          visibleSelectableCount += 1;
          if (selected.has(candidate.modelId)) visibleSelected += 1;
        }
      }
      return {
        visibleCandidates: visible,
        selectable: totalSelectable,
        selectedCount: totalSelected,
        allVisibleSelected: visibleSelectableCount > 0 && visibleSelected === visibleSelectableCount,
      };
    }, [candidates, normalizedQuery, selected]);

  const visibleSelectableIds = useMemo(
    () =>
      visibleCandidates
        .filter((item) => !item.alreadyConfigured)
        .map((item) => item.modelId),
    [visibleCandidates],
  );

  // 静态文案只查一次。此前徽标在每一行里各调两次 formatMessage，
  // 340 个候选就是 680 次 i18n 查表——文案是常量，查表结果不可能变。
  const imageBadgeLabel = intl.formatMessage({
    id: "settings.modelProvider.fetchRemoteModels.image",
  });
  const imageBadgeTitle = intl.formatMessage({
    id: "settings.modelProvider.fetchRemoteModels.supportsImage",
  });
  const configuredLabel = intl.formatMessage({
    id: "settings.modelProvider.fetchRemoteModels.alreadyConfigured",
  });

  return (
    <div
      className="mb-3 overflow-hidden rounded-lg border border-input-border bg-input"
      data-testid={TID_MODEL_PROVIDER_FETCH_REMOTE_PANEL}
    >
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-input-border px-3 py-2">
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
            {/* 总数与已配置数直接摊在标题里：用户不用滚动就知道"这次能加几个"。 */}
            <span className="text-ui-sm font-normal text-foreground-subtle">
              {intl.formatMessage(
                { id: "settings.modelProvider.fetchRemoteModels.summary" },
                { total: candidates.length, configured: candidates.length - selectable },
              )}
            </span>
          </p>
          {/* endpoint 是技术路径，按 DESIGN.md 用等宽字体；截断时靠 title 提供完整值。 */}
          <p className="truncate font-mono text-ui-sm text-foreground-subtle" title={endpoint}>
            {endpoint}
          </p>
        </div>
        {/* 窄屏（<400px）三个按钮换行而不是横向溢出；这里不加 shrink-0，
            让按钮组在放不下时能先收缩、再换行。 */}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {selectable > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onToggleAll(visibleSelectableIds)}
              disabled={saving || loading}
            >
              {intl.formatMessage({
                id: allVisibleSelected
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
      {/* 只有候选足够多时搜索框才出现：一屏能看全的列表加个搜索框只是噪声。 */}
      {candidates.length > 8 ? (
        <div className="border-b border-input-border px-3 py-1.5">
          <Input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={intl.formatMessage({
              id: "settings.modelProvider.fetchRemoteModels.searchPlaceholder",
            })}
            aria-label={intl.formatMessage({
              id: "settings.modelProvider.fetchRemoteModels.searchPlaceholder",
            })}
            className="h-7 rounded-md text-ui-sm"
          />
        </div>
      ) : null}
      {visibleCandidates.length === 0 ? (
        // 两种"空"含义完全不同，必须分开说：远程真没返回模型 vs 搜索没命中。
        <p className="flex items-center justify-center gap-2 px-3 py-6 text-center text-ui-sm text-foreground-subtle">
          {loading ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : null}
          {intl.formatMessage({
            id: loading
              ? "settings.modelProvider.fetchRemoteModels.loading"
              : normalizedQuery
                ? "settings.modelProvider.fetchRemoteModels.noSearchMatch"
                : "settings.modelProvider.fetchRemoteModels.empty",
          })}
        </p>
      ) : (
        <ul className="max-h-72 overflow-y-auto" aria-label={title}>
          {visibleCandidates.map((candidate) => {
            // 重新拉取期间旧列表整块不可操作，避免用户对着即将失效的数据继续勾选。
            const disabled = candidate.alreadyConfigured || saving || loading;
            return (
              <li
                key={candidate.modelId}
                // 行级锚点：验收与自动化需要一个稳定的「这一行是哪个模型」的定位，
                // 而不是从若干 span 的 title 里猜（displayName 与徽标也带 title）。
                data-model-id={candidate.modelId}
                // 340 个候全会全部挂成 DOM，滚动时每帧都要为屏幕外行做样式与绘制。
                // content-visibility 让浏览器跳过视口外行的渲染，并靠 contain-intrinsic-size
                // 提供占位高度避免滚动条跳动——这是原生能力，不值得为此引入虚拟列表依赖。
                style={{ contentVisibility: "auto", containIntrinsicSize: "0 33px" }}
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
                {/* 能力徽标：只在目录确实给出答案时显示，未知就什么都不画。
                    凭空补一个「未知」标签只会让列表更吵。 */}
                {candidate.supportsImage === true ? (
                  <span
                    className="inline-flex h-4 shrink-0 items-center rounded-sm bg-tag px-1 text-ui-xs text-foreground-subtle"
                    title={imageBadgeTitle}
                  >
                    {imageBadgeLabel}
                  </span>
                ) : null}
                {candidate.contextWindow !== undefined ? (
                  <span className="shrink-0 font-mono text-ui-xs text-foreground-subtle">
                    {formatContextWindow(candidate.contextWindow)}
                  </span>
                ) : null}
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
                    {configuredLabel}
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

/**
 * 上下文窗口的人类可读形式。
 *
 * 200000 → "200K"、1048576 → "1M"、4000 → "4K"。
 * 用 K/M 而不是精确数字：候选列表里要一眼比较大小，精确到个位只会挤占宽度。
 */
export function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    // 1_048_576（1024×1024）是「1M 上下文」最常见的实际取值。
    // 直接 toFixed(1) 会渲染成「1.0M」，比 1M 多一个字符又不加信息量；
    // 去掉尾部 .0，让同量级模型在列表里对齐。
    const text = Number.isInteger(millions) ? String(millions) : millions.toFixed(1);
    return `${text.replace(/\.0$/u, "")}M`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

