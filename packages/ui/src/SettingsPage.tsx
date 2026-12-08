import { lazy, Suspense } from "react";
import { Spinner } from "@/components/ui/spinner.js";
import type { SettingsPageProps } from "./SettingsPageContent.js";

// 设置页实现（含模型配置、插件商店、用量图表、设置搜索等）体积远大于主工作区首屏，
// 但 Root 会在设置 tab 激活时才渲染它。这里用懒加载壳把整棵设置页移出启动 chunk：
// 未打开设置时既不下载也不执行这些模块，避免拖慢冷启动。
const LazySettingsPage = lazy(() =>
  import("./SettingsPageContent.js").then((module) => ({ default: module.SettingsPage })),
);

function SettingsPageLoadingFallback() {
  // 与设置层同高，避免 chunk 加载期间内容区塌陷造成布局跳动。
  return (
    <div className="flex h-full w-full items-center justify-center bg-background">
      <Spinner className="size-6 text-foreground-subtle" />
    </div>
  );
}

export function SettingsPage(props: SettingsPageProps) {
  return (
    <Suspense fallback={<SettingsPageLoadingFallback />}>
      <LazySettingsPage {...props} />
    </Suspense>
  );
}
