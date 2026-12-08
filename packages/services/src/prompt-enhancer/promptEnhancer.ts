import type { Event } from "@zcode/rpc";
import type { PromptEnhanceRequest, PromptEnhanceStreamEvent } from "@zcode/shared";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * 输入框提示词增强服务。
 *
 * `enhance` 只通过 `onDidEnhanceEvent` 返回文本，不写回会话、不自动发送；
 * 调用方必须先订阅事件再发起请求，避免丢失首个事件。
 */
export interface IPromptEnhancerService {
  readonly onDidEnhanceEvent: Event<PromptEnhanceStreamEvent>;
  enhance(request: PromptEnhanceRequest): Promise<void>;
  /** 中止指定请求；服务会发出 `error`，message 固定为 `cancelled`。 */
  cancel(requestId: string): void;
}

export const IPromptEnhancerService = createServiceDescriptor<IPromptEnhancerService>(
  ServiceChannels.PromptEnhancer,
);
