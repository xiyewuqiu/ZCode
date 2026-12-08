import { lazy, Suspense } from "react";
import { Spinner } from "@/components/ui/spinner.js";
import type { PluginStorePageProps } from "./PluginStorePage.js";

// 插件商店（列表/详情/市场源对话框/插件管理）只在用户切到商店视图时使用，
// 但主 shell 与 side pane 都静态引用它。这里统一收敛成懒加载组件，
// 让商店相关模块不进入冷启动 chunk，两个调用点只改 import 路径即可。
const LazyPluginStorePage = lazy(() =>
  import("./PluginStorePage.js").then((module) => ({ default: module.PluginStorePage })),
);

export function PluginStorePage(props: PluginStorePageProps) {
  return (
    <Suspense
      fallback={
        <div className="flex h-full w-full items-center justify-center bg-background py-10">
          <Spinner className="size-6 text-foreground-subtle" />
        </div>
      }
    >
      <LazyPluginStorePage {...props} />
    </Suspense>
  );
}
