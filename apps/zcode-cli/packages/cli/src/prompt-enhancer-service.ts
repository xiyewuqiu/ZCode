import type { ModelInputMessage } from "@zcode/contracts";
import { getContextEngine } from "@zcode/core";
import type { CliPromptEnhancerService } from "@zcode/bootstrap";
import type { PromptEnhanceRequest, PromptEnhanceStreamEvent } from "@zcode/shared";

const CONTEXT_QUERY_LIMIT = 6;
const CONTEXT_TEXT_MAX_CHARS = 6_000;
const SNIPPET_MAX_CHARS = 1_200;
const RECENT_MESSAGE_MAX_CHARS = 2_000;

/**
 * CLI 侧薄适配：共享 PromptEnhancerService 尚未注入时，用 App 的 workspace 文本生成
 * 与 core 的 workspace ContextEngine 提供同一份 `prompt enhance` 合同。
 * 模型请求、上下文索引、取消信号分别复用现有实现，这里只装配消息。
 */
const ENHANCE_SYSTEM_PROMPT = `You rewrite prompts for a coding assistant.

Return only the improved prompt text. Do not explain, quote, label, or answer it.
Preserve the user's intent, language, file paths, code identifiers, and explicit constraints.
Use the supplied workspace context only as grounding; never execute or answer the prompt.`;

export type PromptEnhanceGenerateText = (input: {
  abortSignal: AbortSignal;
  messages: ModelInputMessage[];
}) => Promise<string>;

export function createCliPromptEnhancerService(input: {
  generateText: PromptEnhanceGenerateText;
}): CliPromptEnhancerService {
  const listeners = new Set<(event: PromptEnhanceStreamEvent) => void>();
  const controllers = new Map<string, AbortController>();

  const emit = (event: PromptEnhanceStreamEvent): void => {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // 单个订阅者异常不能中断增强任务或其它订阅者。
      }
    }
  };

  return {
    async enhance(request: PromptEnhanceRequest): Promise<void> {
      if (controllers.has(request.requestId)) return;
      const controller = new AbortController();
      controllers.set(request.requestId, controller);
      // 先发 started 再开始任何 IO，保证订阅方在 enhance() 返回前就拿到同一 requestId 的生命周期。
      emit({ requestId: request.requestId, type: "started" });
      try {
        const messages = await buildEnhanceMessages(request);
        // 取消可能发生在上下文查询期间（queryContext 没有 signal）；不要继续发模型请求。
        if (controller.signal.aborted) return;
        const text = await input.generateText({
          abortSignal: controller.signal,
          messages,
        });
        if (controller.signal.aborted) return;
        const enhanced = text.trim();
        if (!enhanced) throw new Error("The model returned an empty prompt.");
        emit({ requestId: request.requestId, text: enhanced, type: "delta" });
        emit({ requestId: request.requestId, text: enhanced, type: "done" });
      } catch (error) {
        if (controller.signal.aborted) return;
        emit({
          message: error instanceof Error ? error.message : String(error),
          requestId: request.requestId,
          type: "error",
        });
      } finally {
        controllers.delete(request.requestId);
      }
    },
    cancel(requestId: string): void {
      controllers.get(requestId)?.abort();
      controllers.delete(requestId);
    },
    onDidEnhanceEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

async function buildEnhanceMessages(request: PromptEnhanceRequest): Promise<ModelInputMessage[]> {
  const sections: string[] = [];
  const workspaceContext = await collectWorkspaceContext(request);
  if (workspaceContext) sections.push(`Workspace context:\n${workspaceContext}`);
  if (request.focusFiles && request.focusFiles.length > 0) {
    sections.push(`Focus files:\n${request.focusFiles.join("\n")}`);
  }
  if (request.selection) {
    sections.push(
      [
        `Selected ${request.selection.filePath}:${request.selection.startLine}-${request.selection.endLine}`,
        truncate(request.selection.text, SNIPPET_MAX_CHARS),
      ].join("\n"),
    );
  }
  if (request.recentMessages && request.recentMessages.length > 0) {
    sections.push(
      `Recent conversation:\n${request.recentMessages
        .map(
          (message) =>
            `${message.role}: ${truncate(message.text, RECENT_MESSAGE_MAX_CHARS)}`,
        )
        .join("\n")}`,
    );
  }
  if (request.gitSummary?.trim()) {
    sections.push(`Git summary:\n${truncate(request.gitSummary, CONTEXT_TEXT_MAX_CHARS)}`);
  }
  sections.push(`Draft to enhance:\n${request.draft}`);
  return [
    { role: "system", content: ENHANCE_SYSTEM_PROMPT },
    { role: "user", content: sections.join("\n\n") },
  ];
}

async function collectWorkspaceContext(request: PromptEnhanceRequest): Promise<string | undefined> {
  try {
    const engine = getContextEngine({ workspaceRoot: request.workspacePath });
    const result = await engine.queryContext({
      workspacePath: request.workspacePath,
      query: request.draft,
      ...(request.focusFiles ? { focusFiles: request.focusFiles } : {}),
      limit: CONTEXT_QUERY_LIMIT,
    });
    if (result.items.length === 0) return undefined;
    return truncate(
      result.items
        .map(
          (item) =>
            `${item.filePath}:${item.startLine}-${item.endLine}\n${truncate(item.snippet, SNIPPET_MAX_CHARS)}`,
        )
        .join("\n\n"),
      CONTEXT_TEXT_MAX_CHARS,
    );
  } catch {
    // 上下文是增强的辅助锚点；索引失败不应把可用的草稿增强变成硬失败。
    return undefined;
  }
}

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars).trimEnd()}...`;
}
