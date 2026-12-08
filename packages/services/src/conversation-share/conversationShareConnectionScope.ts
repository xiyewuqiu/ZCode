import type { IConversationShareService } from "#src/conversation-share/conversationShare.js";

/**
 * 会话分享（云端 publish / import / 管理）已整体下线，所有宿主拿到的都是
 * createUnsupportedConversationShareService 的拒绝实现。这里保留 Desktop 依赖的
 * 导出签名，不再按连接模式包装 rows / attachment 读取管线。
 */
export function scopeConversationShareServiceForAttachment(
  service: IConversationShareService,
  _clientMode: "desktop-continuous" | "web-remote-replayable",
  _agentService?: unknown,
  _connection?: unknown,
): IConversationShareService {
  return service;
}
