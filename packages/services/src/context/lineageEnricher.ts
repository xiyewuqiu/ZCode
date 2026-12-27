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
const MAX_MODEL_OUTPUT_CHARS = 8_000;
const MAX_MODEL_INPUT_CHARS = 16_000;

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
    const selection = await readEnricherSelection(dependencies, input.signal);
    if (input.signal.aborted || !selection) return null;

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
      if (input.signal.aborted) return null;
      // 先按整份响应判定上限；截断 JSON 后再解析可能误收一个残缺对象。
      return parseEnrichment(typeof text === "string" ? text : "");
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
    const selection = await readEnricherSelection(dependencies, input.signal);
    if (input.signal.aborted || !selection) return null;

    const userPrompt = [
      `文件：\`${clamp(input.filePath, 500)}\`${input.language ? ` (${clamp(input.language, 80)})` : ""}`,
      input.imports.length > 0
        ? `导入：${input.imports.slice(0, 10).map((item) => clamp(item, 240)).join("、")}`
        : null,
      input.exports.length > 0
        ? `导出/符号：${input.exports.slice(0, 12).map((item) => clamp(item, 240)).join("；")}`
        : null,
      clamp(input.excerpt, 2_000).trim()
        ? `源码节选：\n\`\`\`\n${clamp(input.excerpt, 2_000).trim()}\n\`\`\``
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
          { role: "user", content: clamp(userPrompt, MAX_MODEL_INPUT_CHARS) },
        ],
        signal: input.signal,
      });
      // 超长响应不能裁出一截就当作有效摘要，队列一旦标为 enriched 就会替换确定性内容。
      if (input.signal.aborted || typeof text !== "string" || text.length > MAX_MODEL_OUTPUT_CHARS) return null;
      const cleaned = text
        .trim()
        .replace(/^```[^\n]*\n?|\n?```$/gu, "")
        .trim();
      return cleaned ? clamp(cleaned, 260) : null;
    } catch (error) {
      if (input.signal.aborted) return null;
      if (isRateLimitOrConcurrencyError(error)) {
        // 只有当前代的限流才交给 fileSummaryQueue 熔断，不能让取消后的迟到错误污染下一代。
        throw error;
      }
      log.debug(undefined, "文件职责摘要增强跳过", {
        filePath: input.filePath,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };
}

function isRateLimitOrConcurrencyError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /\b(?:HTTP\s*)?429\b|rate[_ -]?limit|too many requests|concurrent requests/iu.test(msg);
}

async function readEnricherSelection(
  dependencies: LineageEnrichmentDependencies,
  signal: AbortSignal,
): Promise<ModelSelection | null> {
  if (signal.aborted) return null;
  try {
    const view = await dependencies.modelSelection.getView();
    if (signal.aborted) return null;
    // 配置读取失败不等于没有显式选择。保留既有候选顺序，但同步抛错、异步拒绝或校验异常
    // 只让本轮增强降级，不能在取消后继续发起模型请求。
    const explicit = await dependencies.getPreferredSelection?.();
    return signal.aborted ? null : resolveEnricherSelection(view, explicit);
  } catch (error) {
    if (!signal.aborted) {
      log.debug(undefined, "读取或校验增强模型失败，保留确定性摘要", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return null;
  }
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
    `## 提交\n${clamp(commit.shortSha, 80)} ${clamp(commit.subject, 500)}`,
    clamp(commit.body, 2_000).trim()
      ? `## 提交说明\n${clamp(commit.body, 2_000).trim()}`
      : null,
    `## 确定性摘要\nintent: ${clamp(commit.intent, MAX_INTENT_CHARS)}\nsummary: ${clamp(commit.summary, MAX_SUMMARY_CHARS)}`,
    commit.modules.length > 0
      ? `## 模块\n${commit.modules.slice(0, 8).map((item) => clamp(item, 240)).join("、")}`
      : null,
    commit.files.length > 0
      ? `## 关键文件\n${commit.files.slice(0, 8).map((item) => clamp(item, 500)).join("\n")}`
      : null,
    commit.symbols.length > 0
      ? `## 关键符号\n${commit.symbols.slice(0, 8).map((item) => clamp(item, 240)).join("、")}`
      : null,
    commit.edgeCases.length > 0
      ? `## 已知边界\n${commit.edgeCases.slice(0, 3).map((item) => clamp(item, MAX_EDGE_CASE_CHARS)).join("\n")}`
      : null,
    clamp(commit.excerpt, 2_000).trim()
      ? `## diff 片段\n\`\`\`diff\n${clamp(commit.excerpt, 2_000).trim()}\n\`\`\``
      : null,
  ].filter((section): section is string => Boolean(section));
  // 提示词也必须有硬上限，防止外部缓存或异常提交路径把模型请求撑成无界文本。
  return clamp(sections.join("\n\n"), MAX_MODEL_INPUT_CHARS);
}

function parseEnrichment(text: string): ContextLineageEnrichment | null {
  // 输出不符合约定时不能把错误文案、截断的 JSON 或空对象当作增强成功，否则会永久覆盖确定性历史。
  if (!text || text.length > MAX_MODEL_OUTPUT_CHARS) return null;
  const trimmed = text.trim();
  // 未闭合围栏加长空白会让多段重叠的空白匹配反复回溯，只剥掉成对的外层围栏。
  const payload = trimmed.startsWith("```") && trimmed.endsWith("```")
    ? trimmed.slice(3, -3).replace(/^json/iu, "").trim()
    : trimmed;
  try {
    const parsed: unknown = JSON.parse(payload);
    if (!isRecord(parsed)) return null;
    const intent = typeof parsed.intent === "string" ? clamp(parsed.intent, MAX_INTENT_CHARS).trim() : "";
    const summary = typeof parsed.summary === "string" ? clamp(parsed.summary, MAX_SUMMARY_CHARS).trim() : "";
    if (!intent && !summary) return null;
    const edgeCases = parseEdgeCases(parsed.edgeCases);
    return { intent, summary, ...(edgeCases.length > 0 ? { edgeCases } : {}) };
  } catch {
    return null;
  }
}

function parseEdgeCases(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = clamp(entry, MAX_EDGE_CASE_CHARS).trim();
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
