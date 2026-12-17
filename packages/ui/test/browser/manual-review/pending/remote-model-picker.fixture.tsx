import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import {
  RemoteModelPicker,
  type RemoteModelCandidate,
} from "@/settings/model-provider-section/RemoteModelPicker.js";
import "@/styles.css";

/**
 * 远程模型拉取面板的浏览器验收夹具。
 *
 * 渲染的是**真实组件**（同一个 RemoteModelPicker），只把数据换成可控样本：
 * 覆盖「支持图片 / 明确不支持 / 能力未知 / 已配置 / 4K 与 1M 两种窗口量级」
 * 这几种组合，以及 12 个以上候选（搜索框只在候选超过 8 个时出现）。
 */

const params = new URLSearchParams(location.search);
const theme = params.get("theme") === "light" ? "light" : "dark";
const locale = params.get("locale") === "en-US" ? "en-US" : "zh-CN";
document.documentElement.className = `${theme} theme-zai-${theme}`;
document.documentElement.lang = locale;

const CANDIDATES: RemoteModelCandidate[] = [
  {
    modelId: "glm-5.3-flash",
    displayName: "GLM-5.3-Flash",
    alreadyConfigured: false,
    contextWindow: 1_000_000,
    supportsImage: true,
  },
  {
    modelId: "deepseek-4.1-flash",
    displayName: "DeepSeek 4.1 Flash",
    alreadyConfigured: false,
    contextWindow: 1_048_576,
    supportsImage: true,
  },
  {
    modelId: "text-only-small",
    alreadyConfigured: false,
    contextWindow: 4_000,
    supportsImage: false,
  },
  // 能力未知：两个徽标都不该出现
  { modelId: "unknown-capabilities", alreadyConfigured: false },
  {
    modelId: "already-here",
    alreadyConfigured: true,
    contextWindow: 200_000,
    supportsImage: true,
  },
  { modelId: "kimi-k3.1-pro", alreadyConfigured: false, contextWindow: 262_144, supportsImage: true },
  { modelId: "qwen3.8-max", alreadyConfigured: false, contextWindow: 128_000 },
  { modelId: "minimax-m3", alreadyConfigured: false, contextWindow: 1_000_000, supportsImage: true },
  { modelId: "grok-4.6", alreadyConfigured: false, contextWindow: 256_000 },
  { modelId: "step-5-preview", alreadyConfigured: false, contextWindow: 64_000 },
  { modelId: "mimo-v2.6-pro", alreadyConfigured: false, contextWindow: 200_000, supportsImage: true },
  { modelId: "hy4-preview", alreadyConfigured: false, contextWindow: 32_768 },
];

function Fixture() {
  const [selected, setSelected] = useState<ReadonlySet<string>>(
    new Set(CANDIDATES.filter((item) => !item.alreadyConfigured).map((item) => item.modelId)),
  );
  // 「全选只作用于筛选结果」的验收需要一个真实可观察的计数，放在页面顶部。
  return (
    // 真实组件依赖 useZCodeIntl，必须包在 Provider 内：
    // 这正是浏览器验收才能发现的问题——类型检查和单测都看不到「运行时报错、页面空白」。
    <ZCodeIntlProvider initialLocale={locale}>
      <main className="min-h-dvh bg-background p-4 text-foreground">
        <div className="mx-auto max-w-3xl">
          <p
            data-testid="selected-count"
            className="mb-2 font-mono text-ui-sm text-foreground-subtle"
          >
            selected={selected.size}
          </p>
          <RemoteModelPicker
            endpoint="https://api.example.com/v1/models"
            candidates={CANDIDATES}
            selected={selected}
            onToggle={(modelId) =>
              setSelected((current) => {
                const next = new Set(current);
                if (next.has(modelId)) next.delete(modelId);
                else next.add(modelId);
                return next;
              })
            }
            onToggleAll={(modelIds) =>
              setSelected((current) => {
                const allSelected =
                  modelIds.length > 0 && modelIds.every((modelId) => current.has(modelId));
                if (allSelected) {
                  const next = new Set(current);
                  for (const modelId of modelIds) next.delete(modelId);
                  return next;
                }
                return new Set([...current, ...modelIds]);
              })
            }
            onCancel={() => undefined}
            onConfirm={() => undefined}
            saving={false}
            loading={false}
          />
        </div>
      </main>
    </ZCodeIntlProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
