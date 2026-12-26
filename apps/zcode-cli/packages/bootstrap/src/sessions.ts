import { createConfig } from "@zcode/adapters/config";
import { openStartupSqliteSessionStore } from "@zcode/adapters/storage";
import type { MessageWithParts, SessionId, SessionInfo, SessionStorePort } from "@zcode/contracts";
import { getConversationMessageProjectionPolicy } from "@zcode/shared";
import type { ListZCodeSessionsOptions, ResolveLatestSessionOptions } from "./app/types.js";
import { getSessionDbPath, isClosableSessionStore } from "./app/session-store.js";

/** `/resume` 只读预览的一行：由消息事实投影，不含推断内容。 */
export type SessionPreviewEntry = {
  role?: string;
  text: string;
  time?: string;
};

/** `SessionInfo` 的可选扩展：老调用方忽略此字段即可，保持向后兼容。 */
export type SessionWithPreview = SessionInfo & {
  preview?: SessionPreviewEntry[];
};

/** 与 TUI 选择面板预览块的行数上限保持一致。 */
export const SESSION_PREVIEW_MESSAGE_LIMIT = 4;

/** 单条摘要超过此字符数时截断，避免把长篇消息塞进单行预览。 */
export const SESSION_PREVIEW_TEXT_MAX_CHARS = 120;

/**
 * 只给最近更新的前 K 个会话读取消息预览。
 *
 * 为什么有上限：`SessionStorePort.messages` 没有 limit 参数，`/resume` 列表最多 50 个会话；
 * 逐个读全量历史会拖慢面板打开。其余会话保持原有 `secondary + meta` 元数据展示。
 */
export const SESSION_PREVIEW_MAX_SESSIONS = 10;

export async function resolveLatestSession(
  options: ResolveLatestSessionOptions,
): Promise<SessionInfo | null> {
  const ownsStore = options.sessionStore === undefined;
  let sessionStore = options.sessionStore;
  if (!sessionStore) {
    const configResult = createConfig({ env: options.env });
    sessionStore = await openStartupSqliteSessionStore({ dbPath: getSessionDbPath(configResult) });
  }

  try {
    const sessions = await sessionStore.listSessions({
      directory: options.directory,
      limit: 1,
      roots: true,
    });
    return sessions[0] ?? null;
  } finally {
    if (ownsStore && isClosableSessionStore(sessionStore)) {
      sessionStore.close();
    }
  }
}

export async function listZCodeSessions(
  options: ListZCodeSessionsOptions = {},
): Promise<SessionWithPreview[]> {
  const ownsStore = options.sessionStore === undefined;
  let sessionStore = options.sessionStore;
  if (!sessionStore) {
    const configResult = createConfig({ env: options.env });
    sessionStore = await openStartupSqliteSessionStore({ dbPath: getSessionDbPath(configResult) });
  }

  try {
    const sessions = await sessionStore.listSessions({
      directory: options.directory,
      limit: options.limit ?? 50,
      roots: true,
    });
    // 预览是 additive 字段；列表顺序、筛选与恢复语义完全不变。
    return await attachSessionPreviews(sessionStore, sessions);
  } finally {
    if (ownsStore && isClosableSessionStore(sessionStore)) {
      sessionStore.close();
    }
  }
}

async function attachSessionPreviews(
  sessionStore: SessionStorePort,
  sessions: readonly SessionInfo[],
): Promise<SessionWithPreview[]> {
  const previews = new Map<string, SessionPreviewEntry[]>();
  for (const session of sessions.slice(0, SESSION_PREVIEW_MAX_SESSIONS)) {
    const preview = await readSessionPreview(sessionStore, session.id);
    if (preview.length > 0) {
      previews.set(String(session.id), preview);
    }
  }

  return sessions.map((session) => {
    const preview = previews.get(String(session.id));
    return preview ? { ...session, preview } : session;
  });
}

async function readSessionPreview(
  sessionStore: SessionStorePort,
  sessionID: SessionId,
): Promise<SessionPreviewEntry[]> {
  try {
    // 用既有的 index 内容档做轻量读取：SQL 侧裁掉 reasoning / tool 大正文，
    // 预览只读展示，不回写、不用于恢复模型上下文。
    const messages = await sessionStore.messages({ sessionID, contentProfile: "index" });
    return projectSessionPreview(messages);
  } catch {
    // 单个会话读取失败只丢预览；列表继续返回，调用方回退到 secondary + meta。
    return [];
  }
}

export function projectSessionPreview(
  messages: readonly MessageWithParts[],
  limit = SESSION_PREVIEW_MESSAGE_LIMIT,
): SessionPreviewEntry[] {
  const entries: SessionPreviewEntry[] = [];
  // 从尾部反推，避免先投影整段历史。
  for (let index = messages.length - 1; index >= 0 && entries.length < limit; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    const entry = previewEntryForMessage(message);
    if (entry) entries.push(entry);
  }
  // 输出保持时间正序（最旧在前），与对话阅读方向一致。
  return entries.reverse();
}

function previewEntryForMessage(message: MessageWithParts): SessionPreviewEntry | undefined {
  const role = message.info.role;
  const policy = getConversationMessageProjectionPolicy(message);
  if (role === "user") {
    // 只展示真实用户输入；compact summary / goal 续跑 / 后台通知等模型上下文不冒充用户发言。
    if (policy !== "realUserInput") return undefined;
  } else if (role === "assistant") {
    // 摘要、内部合成与模型上下文 carrier 不是对话正文。
    if (policy !== "visibleAssistant") return undefined;
  } else {
    return undefined;
  }

  const text = messagePreviewText(message);
  if (!text) return undefined;

  const time = formatPreviewTime(message.info.time?.created);
  return {
    role: role === "user" ? "user" : "agent",
    text,
    ...(time ? { time } : {}),
  };
}

function messagePreviewText(message: MessageWithParts): string | undefined {
  const chunks: string[] = [];
  for (const part of message.parts) {
    if (part.type === "text" && !part.ignored && typeof part.text === "string") {
      chunks.push(part.text);
    } else if (message.info.role === "user" && part.type === "file") {
      chunks.push(`[Attached file: ${part.filename ?? part.url}]`);
    } else if (message.info.role === "user" && part.type === "agent") {
      chunks.push(`[Selected agent: ${part.name}]`);
    }
  }
  return truncatePreviewText(chunks.join(" "));
}

function truncatePreviewText(value: string): string | undefined {
  const normalized = value.replace(/\s+/gu, " ").trim();
  if (!normalized) return undefined;
  if (normalized.length <= SESSION_PREVIEW_TEXT_MAX_CHARS) return normalized;
  return `${normalized.slice(0, SESSION_PREVIEW_TEXT_MAX_CHARS - 3).trimEnd()}...`;
}

function formatPreviewTime(createdAt: unknown): string | undefined {
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return undefined;
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return undefined;
  // 与 CLI 既有 formatTime 的 UTC ISO 口径保持一致，预览只显示到分钟。
  return date.toISOString().slice(11, 16);
}
