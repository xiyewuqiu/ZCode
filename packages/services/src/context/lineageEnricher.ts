import {
  completeNewModelSelection,
  validateModelSelectionOptions,
  type ModelSelectionView,
} from "@zcode/provider";
import type { ModelSelection } from "@zcode/shared";
import type {
  ContextFileSummaryEnricher,
  ContextFileSummaryInput,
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

const FILE_SUMMARY_SYSTEM_INSTRUCTION = `你是 ZCode 的源码文件职责摘要器。根据文件路径、导入依赖、导出符号与首段源码，用 1~2 句简练中文+关键英文符号写清该文件的核心职责、状态所有权或契约角色。
硬性约束：只依据输入中真实出现的代码与符号，严禁猜测或编造；控制在 180 字以内，只输出摘要正文，不加标题、前缀或代码块。`;

export interface LineageEnrichmentDependencies {
  modelSelection: { getView(): Promise<ModelSelectionView> };
  getPreferredSelection?: () => Promise<ModelSelection | undefined>;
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
    const selection = resolveEnricherSelection(
      view,
      await dependencies.getPreferredSelection?.().catch(() => undefined),
    );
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

/**
 * 用宿主当前增强模型为高优先级源码文件生成简练的双语职责摘要，供双粒度语义向量使用。
 */
export function createFileSummaryEnricher(
  dependencies: LineageEnrichmentDependencies,
): ContextFileSummaryEnricher {
  return async (input: ContextFileSummaryInput): Promise<string | null> => {
    if (input.signal.aborted) return null;
    let view: ModelSelectionView;
    try {
      view = await dependencies.modelSelection.getView();
    } catch {
      return null;
    }
    const selection = resolveEnricherSelection(
      view,
      await dependencies.getPreferredSelection?.().catch(() => undefined),
    );
    if (!selection) return null;

    const userPrompt = [
      `文件：\`${input.filePath}\`${input.language ? ` (${input.language})` : ""}`,
      input.imports.length > 0 ? `导入：${input.imports.slice(0, 10).join("、")}` : null,
      input.exports.length > 0 ? `导出/符号：${input.exports.slice(0, 12).join("；")}` : null,
      input.excerpt.trim()
        ? `源码节选：\n\`\`\`\n${clamp(input.excerpt.trim(), 2_000)}\n\`\`\``
        : null,
    ]
      .filter((section): section is string => Boolean(section))
      .join("\n\n");

    try {
      const text = await dependencies.generateText({
        workspacePath: input.workspacePath,
        selection,
        messages: [
          { role: "system", content: FILE_SUMMARY_SYSTEM_INSTRUCTION },
          { role: "user", content: userPrompt },
        ],
        signal: input.signal,
      });
      const cleaned = text
        .trim()
        .replace(/^```[^\n]*\n?|\n?```$/gu, "")
        .trim();
      return cleaned ? clamp(cleaned, 260) : null;
    } catch (error) {
      if (isRateLimitOrConcurrencyError(error)) {
        // 限流/并发满错误必须透传给 fileSummaryQueue 熔断，禁止静默返回 null 导致连续撞墙 12 次。
        throw error;
      }
      if (!input.signal.aborted) {
        log.debug(undefined, "文件职责摘要增强跳过", {
          filePath: input.filePath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return null;
    }
  };
}

function isRateLimitOrConcurrencyError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /\b(?:HTTP\s*)?429\b|rate[_ -]?limit|too many requests|concurrent requests/iu.test(msg);
}

function resolveEnricherSelection(
  view: ModelSelectionView,
  explicitSelection?: ModelSelection,
): ModelSelection | null {
  const candidates = explicitSelection ? [explicitSelection, view.preferredSelection] : [view.preferredSelection];
  for (const selection of candidates) {
    if (!selection) continue;
    const provider = view.providers.find((item) => item.providerId === selection.providerId);
    const model = provider?.models.find((item) => item.modelId === selection.modelId);
    if (!provider || !model) continue;
    const validation = validateModelSelectionOptions(model, selection);
    if (validation.ok) return selection;
    if (validation.code === "reasoning-level-missing") {
      const completed = completeNewModelSelection(view, selection);
      if (completed) return completed;
    }
  }
  return null;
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
