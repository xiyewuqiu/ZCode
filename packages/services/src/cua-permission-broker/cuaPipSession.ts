import type { PipSessionEvent } from "@zcode/zcode-cua/pip-session";
import { ServiceChannels } from "@zcode/shared";

import { createServiceDescriptor } from "../descriptors.js";

type FocusEvent = Extract<PipSessionEvent, { kind: "focus-changed" }>;
type LifecycleEvent = Exclude<PipSessionEvent, FocusEvent>;

export interface CuaPipSessionService {
  /**
   * 本会话是否真的能把事件投递出去。
   *
   * 修复原因：CUA 在当前版本是占位能力（cuaLocalRuntime 硬编码 enabled: false），
   * 但上层仍按焦点变化持续调用 publishFocus —— 实测单日 260 次丢弃、同一秒最多 4 次，
   * 每次都要构造事件、走一遍服务调用再在接收端判空。调用方先问这个开关就能整条短路。
   */
  isEnabled(): boolean;
  publishFocus(event: FocusEvent): Promise<void>;
  publishLifecycle(event: LifecycleEvent): Promise<void>;
  dispose(): void;
}

export const ICuaPipSessionService = createServiceDescriptor<CuaPipSessionService>(
  ServiceChannels.CuaPipSession,
);
