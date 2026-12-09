/**
 * desktop-renderer-shims 对外契约：调用方要想正确调用就必须知道的一切都写在这里；其余对外不可见。
 * 每个方法注释写清：前置/后置条件、幂等性、发出哪些事件、是否等待持久化。
 */
export type DesktopRendererShimsId = string & { readonly __brand: "DesktopRendererShimsId" };

export interface DesktopRendererShimsContract {
  // TODO(desktop-renderer-shims): 一个意图一个方法，不超过 8 个。
}
