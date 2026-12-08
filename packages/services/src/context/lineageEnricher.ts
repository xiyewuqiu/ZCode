import {
  completeNewModelSelection,
  validateModelSelectionOptions,
  type ModelSelectionView,
} from "@zcode/provider";
import type { ModelSelection } from "@zcode/shared";
import type {
  ContextLineageEnricher,
  ContextLineageEnrichment,
  ContextLineageEnrichmentInput,
} from "@zcode/context-engine";
import { createServiceLogger } from "#src/logger/serviceLogger.js";

const log = createServiceLogger("context-lineage");

const MAX_INTENT_CHARS = 200;
const MAX_SUMMARY_CHARS = 600;
const MAX_EDGE_CASE_CHARS = 180;
const MAX_EDGE_CASES = 3;

const SYSTEM_INSTRUCTION = `你是 ZCode 的 Git 历史摘要器。根据提交信息和有界 diff 片段，提炼这次提交的架构决策、修复模式或模块约定。
只依据输入中真实出现的内容，不要推测未出现的文件、函数或结论。
严格输出一个 JSON 对象，不要输出 Markdown 代码块或额外解释：
{"intent":"一句话变更意图","summary":"2-3 句变更摘要，点出关键模块与符号","edgeCases":["这次提交修复或覆盖的边界情况"]}
edgeCases 没有证据时输出空数组；所有字段使用提交说明本身的语言。`;

export interface LineageEnrichmentDependencies {
  modelSelection: { getView(): Promise<ModelSelectionView> };
  generateText(input: {
    workspacePath: string;
    selection: ModelSelection;
    messages: readonly { role: "system" | "user"; content: string }[];
    signal: AbortSignal;
  }): Promise<string>;
}

/**
 * 用宿主当前配置的增强模型（preferredSelection）生成提交摘要。
 * 不可解析时返回 null；索引器会把 null 当作“本轮不增强”，始终保留确定性摘要。
 */
export function createLineageModelEnricher(
  dependencies: LineageEnrichmentDependencies,
): ContextLineageEnricher {
  return async (input: ContextLineageEnrichmentInput): Promise<ContextLineageEnrichment | null> => {
    if (input.signal.aborted) return null;

    let view: ModelSelectionView;
    try {
      view = await dependencies.modelSelection.getView();
    } catch (error) {
      log.debug(undefined, "读取增强模型失败，跳过历史摘要增强", {
        workspacePath: input.workspacePath,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    const selection = resolveSelection(view);
    if (!selection) return null;

    try {
      const text = await dependencies.generateText({
        workspacePath: input.workspacePath,
        selection,
        messages: [
          { role: "system", content: SYSTEM_INSTRUCTION },
          { role: "user", content: buildUserContent(input) },
        ],
        signal: input.signal,
      });
      return parseEnrichment(text);
    } catch (error) {
      // 取消/超时/模型不可用都不影响确定性摘要；索引器会停止本轮剩余候选。
      if (!input.signal.aborted) {
        log.debug(undefined, "历史摘要模型增强失败", {
          workspacePath: input.workspacePath,
          sha: input.commit.shortSha,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return null;
    }
  };
}

function resolveSelection(view: ModelSelectionView): ModelSelection | null {
  const selection = view.preferredSelection;
  if (!selection) return null;
  const provider = view.providers.find((item) => item.providerId === selection.providerId);
  const model = provider?.models.find((item) => item.modelId === selection.modelId);
  if (!provider || !model) return null;
  const validation = validateModelSelectionOptions(model, selection);
  if (validation.ok) return selection;
  return validation.code === "reasoning-level-missing"
    ? (completeNewModelSelection(view, selection) ?? null)
    : null;
}

function buildUserContent(input: ContextLineageEnrichmentInput): string {
  const commit = input.commit;
  const sections = [
    `## 提交\n${commit.shortSha} ${commit.subject}`,
    commit.body.trim() ? `## 提交说明\n${clamp(commit.body.trim(), 2_000)}` : null,
    `## 确定性摘要\nintent: ${commit.intent}\nsummary: ${commit.summary}`,
    commit.modules.length > 0 ? `## 模块\n${commit.modules.join("、")}` : null,
    commit.files.length > 0 ? `## 关键文件\n${commit.files.join("\n")}` : null,
    commit.symbols.length > 0 ? `## 关键符号\n${commit.symbols.join("、")}` : null,
    commit.edgeCases.length > 0 ? `## 已知边界\n${commit.edgeCases.join("\n")}` : null,
    commit.excerpt.trim()
      ? `## diff 片段\n\`\`\`diff\n${clamp(commit.excerpt.trim(), 2_000)}\n\`\`\``
      : null,
  ].filter((section): section is string => Boolean(section));
  return sections.join("\n\n");
}

function parseEnrichment(text: string): ContextLineageEnrichment | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1));
      if (isRecord(parsed)) {
        const intent =
          typeof parsed.intent === "string" ? clamp(parsed.intent.trim(), MAX_INTENT_CHARS) : "";
        const summary =
          typeof parsed.summary === "string" ? clamp(parsed.summary.trim(), MAX_SUMMARY_CHARS) : "";
        if (intent || summary) {
          const edgeCases = parseEdgeCases(parsed.edgeCases);
          return {
            intent,
            summary,
            ...(edgeCases.length > 0 ? { edgeCases } : {}),
          };
        }
      }
    } catch {
      // JSON 解析失败时退回“整段文本作为摘要”，不让模型格式波动吞掉可用信息。
    }
  }

  const summary = clamp(trimmed, MAX_SUMMARY_CHARS);
  return summary ? { intent: "", summary } : null;
}

function parseEdgeCases(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = clamp(entry.trim(), MAX_EDGE_CASE_CHARS);
    if (trimmed) result.push(trimmed);
    if (result.length >= MAX_EDGE_CASES) break;
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clamp(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(0, maxChars);
}
