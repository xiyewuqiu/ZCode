// ============================================================
// Context Builder - System prompt assembly
// ============================================================

import { createHash } from "node:crypto";
import type { ModelInputMessage, ModelToolContract } from "@zcode/contracts";
import type {
  ContextMetaUserAttachment,
  ContextSection,
  ContextBuildResult,
  ContextBuilderConfig,
  EnvInfo,
} from "./types.js";
import type { ToolRegistry } from "../tool/registry.js";
import { estimateMessageTokens } from "../compact/index.js";
import { estimateTokens } from "./utils.js";
import { buildCliPrefixSection } from "./sections/cli-prefix.js";
import { buildIdentitySection } from "./sections/identity.js";
import { buildWorkflowActorIdentitySection } from "./sections/workflow-actor.js";
import { buildEnvironmentSections, buildGitSystemContextSection } from "./sections/env-info.js";
import { buildRequestUserContextSection } from "./sections/request-user-context.js";
import { buildCurrentDateSection } from "./sections/current-date.js";
import { buildMemorySection } from "./sections/memory.js";
import { ACTIVE_PROJECT_MEMORY_RETRIEVAL_BRANCH } from "../memory/project-memory-retrieval-branch.js";
import { buildDesktopContextSection } from "./sections/desktop.js";
import { buildRepoNavigationSection } from "./sections/repo-navigation.js";
import {
  buildContextManagementSection,
  buildDynamicBehaviorSection,
  buildFinishingWorkSection,
  buildMemoryNotesSection,
  buildSessionGuidanceSection,
  buildTotalTokensSection,
} from "./dynamic-sections.js";

// -----------------------------------------------
// Context Builder
// -----------------------------------------------

const EPHEMERAL_CACHE_CONTROL = { type: "ephemeral" as const };
/**
 * stable system 段用 1 小时缓存。
 *
 * 这份内容是整个会话里最稳定的前缀（工具说明、行为准则按固定顺序拼装）。
 * 默认 5 分钟的有效期会在用户读完回复、离开一会儿再回来追问时整段失效，
 * 每次重建都按全价计费。业界实测把最稳定前缀的有效期拉长后，缓存命中率可从
 * 个位数升到八成以上、总成本降一半左右——缓存写入按 1.25 倍、读取按十分之一
 * 计价时，「写一次、读多次」在会话场景里几乎总是划算。
 *
 * dynamic system 段继续用默认 5 分钟：它含日期与环境更新，本来就会变，
 * 拉长有效期只会占缓存配额而不产生命中。
 */
const STABLE_SYSTEM_CACHE_CONTROL = { type: "ephemeral", ttl: "1h" } as const;

export class ContextBuilder {
  private config: ContextBuilderConfig;
  private customSections: ContextSection[] = [];

  constructor(config: ContextBuilderConfig) {
    this.config = config;
  }

  /**
   * 保留兼容入口。工具说明由 model request 的 tools 字段承载，不再镜像进 system prompt。
   */
  setToolRegistry(_registry: ToolRegistry): this {
    return this;
  }

  setEnvInfo(envInfo: EnvInfo): this {
    this.config = {
      ...this.config,
      envInfo,
    };
    return this;
  }

  /**
   * 添加自定义 section（用于后续扩展）
   */
  addSection(
    section: Omit<ContextSection, "chars" | "tokens" | "injectionTarget" | "cacheHint"> &
      Partial<Pick<ContextSection, "injectionTarget" | "cacheHint">>,
  ): this {
    this.customSections.push({
      ...section,
      injectionTarget: section.injectionTarget ?? "system",
      cacheHint: section.cacheHint ?? "dynamic",
      chars: section.content.length,
      tokens: estimateTokens(section.content),
    });
    return this;
  }

  /**
   * 构建 context，返回结构化结果
   */
  build(): ContextBuildResult {
    const sections: ContextSection[] = [];
    const activeOutputStyle = this.config.outputStyle?.prompt.trim()
      ? this.config.outputStyle
      : undefined;
    // 自定义 system prompt 原样发送，不 trim；只有全空白时视为未设置。
    const customSystemPrompt = this.config.customSystemPrompt;
    const hasCustomSystemPrompt = Boolean(customSystemPrompt?.trim());
    // 工作流子代理身份：第三条路径。与
    // customSystemPrompt 互斥——两者同在只可能是接线错误（persona 该经 workflowActor 进来，
    // 不该再塞 systemPrompt），大声失败而不是默默二选一。
    const workflowActor = this.config.workflowActor;
    if (workflowActor !== undefined && hasCustomSystemPrompt) {
      throw new Error(
        "ContextBuilder: workflowActor and customSystemPrompt are mutually exclusive",
      );
    }
    const isWorkflowActor = workflowActor !== undefined;
    const midConversationSystem = this.config.midConversationSystem !== false;

    // 1. CLI / 产品前缀。工作流子代理只向脚本返回结果，
    // 不使用面向用户交互的身份前缀，直接以工作流身份开头。
    if (!isWorkflowActor) {
      sections.push(buildCliPrefixSection());
    }

    // 2. Stable agent behavior or custom prompt body
    if (hasCustomSystemPrompt) {
      sections.push(
        createSection({
          name: "Custom System Prompt",
          source: "custom_system_prompt",
          injectionTarget: "system",
          cacheHint: "stable",
          content: customSystemPrompt ? `\n${customSystemPrompt}` : "",
        }),
      );
    } else if (workflowActor !== undefined) {
      sections.push(buildWorkflowActorIdentitySection(workflowActor, midConversationSystem));
    } else {
      sections.push(buildIdentitySection(activeOutputStyle, midConversationSystem));
    }

    // 环境与模型是运行时公告（meta_user），不进 system；使用自定义 prompt 时也照常发送。
    const environmentSections = buildEnvironmentSections(
      this.config.envInfo,
      this.config.model,
      this.config.additionalDirectories,
    );

    // 3. Dynamic system context
    // custom prompt 不是只替换 stable body，而是跳过默认 system prompt 的动态段；否则用户
    // 提供 custom prompt 后仍会混入 Session Guidance 等动态 system 段。
    // 工作流子代理跳过其中面向「与用户对话」的三段（desktop、Dynamic Behavior、session
    // guidance——契约里已把 Report outcomes faithfully 搬过去），也跳过 Finishing work 与
    // memory notes 两段；保留 memory、Context management 与 token 预算行。
    if (!hasCustomSystemPrompt) {
      if (!isWorkflowActor && this.config.presentationSurface === "zcode_desktop") {
        sections.push(buildDesktopContextSection(Boolean(this.config.genUiOutputDirectory)));
      }

      // behaviour part right after stable sp...
      if (!isWorkflowActor) {
        sections.push(buildDynamicBehaviorSection());
      }

      // Session-specific guidance
      const sessionGuidanceSection = isWorkflowActor
        ? null
        : buildSessionGuidanceSection(
            this.config.guidanceToolNames ?? [],
            (this.config.skills?.skills.length ?? 0) > 0,
          );
      if (sessionGuidanceSection) {
        sections.push(sessionGuidanceSection);
      }

      // 大仓库导航：只在索引工具实际可用时出现，模型不会被指向缺席的工具。
      const repoNavigationSection = buildRepoNavigationSection(
        this.config.guidanceToolNames ?? [],
      );
      if (repoNavigationSection) {
        sections.push(repoNavigationSection);
      }

      // Memory
      if (this.config.memoryRoot) {
        const memorySection = buildMemorySection(
          this.config.memoryRoot,
          ACTIVE_PROJECT_MEMORY_RETRIEVAL_BRANCH,
        );
        if (memorySection) {
          sections.push(memorySection);
        }
      }
      sections.push(...environmentSections);

      // Context Management
      sections.push(buildContextManagementSection());
      // 工作流子代理有自己的收尾契约，不收主会话的这两段。
      if (!isWorkflowActor) {
        sections.push(buildFinishingWorkSection(), buildMemoryNotesSection());
      }
      const totalTokensSection = buildTotalTokensSection(this.config.totalTokensReminder === true);
      if (totalTokensSection) {
        sections.push(totalTokensSection);
      }

      const gitSystemContextSection = buildGitSystemContextSection(this.config.envInfo);
      if (gitSystemContextSection) {
        sections.push(gitSystemContextSection);
      }
    } else {
      sections.push(...environmentSections);
    }

    // 4. Skill 列表不在这里渲染：由 runtime 的 skills_listing 收集器按实时目录追加增量
    //（根目录 docs/skills-live-catalog.md）。这里曾按会话开始时的目录再渲染一份完整列表，
    // 改为增量后没有读取方，删除。

    // 5. Meta user context（workspace instructions / project memory）；日期是其后的独立公告。
    const requestUserContextSection = buildRequestUserContextSection({
      userInstructions: this.config.userInstructions,
      memoryIndexContent: this.config.memoryIndexContent,
      memoryRoot: this.config.memoryRoot,
    });
    if (requestUserContextSection) {
      sections.push(requestUserContextSection);
    }

    const currentDateSection = buildCurrentDateSection(this.config.currentDate);
    if (currentDateSection) {
      sections.push(currentDateSection);
    }

    // 6. Custom sections
    sections.push(...this.customSections);

    const orderedSections = orderSectionsForInjection(sections);

    // 计算总计
    const totalChars = orderedSections.reduce((sum, s) => sum + s.chars, 0);
    const totalTokens = orderedSections.reduce((sum, s) => sum + s.tokens, 0);

    const systemMessages = this.assembleSystemMessages(orderedSections);
    const metaUserAttachments = buildMetaUserAttachments(orderedSections);

    return {
      sections: orderedSections,
      totalChars,
      totalTokens,
      systemMessages,
      metaUserAttachments,
    };
  }

  private assembleSystemMessages(sections: ContextSection[]): ModelInputMessage[] {
    const messages: ModelInputMessage[] = [];

    const cliPrefixContent = buildSectionContent(
      sections.filter(
        (section) => section.injectionTarget === "system" && section.source === "cli_prefix",
      ),
    );
    if (cliPrefixContent) {
      messages.push({
        role: "system",
        content: cliPrefixContent,
      });
    }

    const stableBodyContent = buildSectionContent(
      sections.filter(
        (section) =>
          section.injectionTarget === "system" &&
          section.cacheHint === "stable" &&
          section.source !== "cli_prefix",
      ),
    );
    if (stableBodyContent) {
      messages.push({
        role: "system",
        content: stableBodyContent,
        cacheControl: STABLE_SYSTEM_CACHE_CONTROL,
      });
    }

    const dynamicSystemContent = buildSectionContent(
      sections.filter(
        (section) => section.injectionTarget === "system" && section.cacheHint === "dynamic",
      ),
    );
    if (dynamicSystemContent) {
      messages.push({
        role: "system",
        // ZCode by design：Main Agent 的 dynamic system block 自带左边界，所有 provider 保持一致。
        content: `\n\n${dynamicSystemContent}`,
        cacheControl: EPHEMERAL_CACHE_CONTROL,
      });
    }

    return messages;
  }
}

// 环境（含 Desktop 段）、模型、日期由运行时按当前事实宣告；builder 只保留 section 作开关与用量统计。
const RUNTIME_ANNOUNCED_SOURCES: ReadonlySet<ContextSection["source"]> = new Set([
  "env_info",
  "desktop_context",
  "model",
  "current_date",
]);

export function buildMetaUserAttachments(sections: ContextSection[]): ContextMetaUserAttachment[] {
  // 来源明确分流；不再把日期、环境和 Git 折进指令 carrier。
  const sourceMap: Partial<Record<ContextSection["source"], ContextMetaUserAttachment["source"]>> =
    {
      request_user_context: "context_prefix",
      session_context: "session_context",
    };
  const attachments: ContextMetaUserAttachment[] = [];
  for (const attachmentSource of Object.values(sourceMap)) {
    const grouped = sections.filter(
      (section) =>
        section.injectionTarget === "meta_user" &&
        !RUNTIME_ANNOUNCED_SOURCES.has(section.source) &&
        (sourceMap[section.source] ?? "context_prefix") === attachmentSource,
    );
    const content = buildSectionContent(grouped);
    if (!content) continue;
    const files = grouped.flatMap((section) => section.instructionFiles ?? []);
    attachments.push({
      source: attachmentSource,
      content,
      ...(files.length > 0 ? { files } : {}),
    });
  }
  return attachments;
}

function orderSectionsForInjection(sections: ContextSection[]): ContextSection[] {
  return [
    ...sections.filter(
      (section) => section.injectionTarget === "system" && section.cacheHint === "stable",
    ),
    ...sections.filter(
      (section) => section.injectionTarget === "system" && section.cacheHint === "dynamic",
    ),
    ...sections.filter(
      (section) => section.injectionTarget === "meta_user" && section.cacheHint === "stable",
    ),
    ...sections.filter(
      (section) => section.injectionTarget === "meta_user" && section.cacheHint === "dynamic",
    ),
  ];
}

function buildSectionContent(sections: ContextSection[]): string {
  return sections.map((section) => section.content).join("\n\n");
}

function createSection(input: {
  name: string;
  source: ContextSection["source"];
  injectionTarget: ContextSection["injectionTarget"];
  cacheHint: ContextSection["cacheHint"];
  content: string;
}): ContextSection {
  return {
    ...input,
    chars: input.content.length,
    tokens: estimateTokens(input.content),
    preview: input.content.slice(0, 100),
  };
}

// -----------------------------------------------
// Factory
// -----------------------------------------------

export function createContextBuilder(config: ContextBuilderConfig): ContextBuilder {
  return new ContextBuilder(config);
}

// ============================================================
// Prompt cache prefix fingerprint（Wave 1.5 KV 缓存监视器）
// ============================================================
//
// 只为一个问题服务：这次请求「本应被缓存的前缀」到底有没有被 provider 命中。
// 因此这里不哈希整个对话，只覆盖真正进入缓存前缀的部分：
//
//   1. stable system 段：CLI 前缀 + builder 标了 1h 的稳定主体
//      （本文件的 STABLE_SYSTEM_CACHE_CONTROL）；
//   2. tools：provider 实际收到的 name/description/inputSchema（外加 strict /
//      providerNative 这类会改变序列化的声明）；
//   3. 会话最早的少量非 system 消息（默认 2 条），用来区分「同 system/tools 的
//      不同会话」，并在压缩替换历史后自然让指纹变化。
//
// 动态 system 段（日期/环境/memory）刻意不进指纹：它本来就是每轮可变的
// ephemeral(5m) 缓存，把它算进来会让每天/每次环境变化的请求都被误报成冷前缀。
// 指纹内嵌 provider/model 身份：换模型即换指纹，上一次的缓存统计不会错误归因。
//
// 纯函数：不读时钟、不读 runtime 状态，输出只由入参决定，方便单测和复算。

/** 参与指纹的会话最早消息条数；调大会把「整个对话」拖进指纹，违背本模块边界。 */
export const CACHE_PREFIX_HEAD_MESSAGE_LIMIT = 2;

/** 指纹口径版本；改哈希内容/顺序时必须一起升，避免新旧值混比。 */
const CACHE_PREFIX_FINGERPRINT_VERSION = "zcode-cache-prefix-v5";

/** sha256 前 16 位足够做进程内比对，日志里也更短。 */
const FINGERPRINT_HEX_LENGTH = 16;

export interface CachePrefixModelIdentity {
  providerId: string;
  modelId: string;
}

export interface CachePrefixInput {
  model: CachePrefixModelIdentity;
  messages: readonly ModelInputMessage[];
  tools: readonly ModelToolContract[];
}

export interface CachePrefixFingerprint {
  providerId: string;
  modelId: string;
  /** 稳定指纹（sha256 前 16 位）；同一可缓存前缀恒等。 */
  fingerprint: string;
  /** 本应被缓存的前缀体量：stable system + tools + 最早消息的估算 token。 */
  expectedCacheableTokens: number;
  stableSystemTokens: number;
  toolTokens: number;
  prefixMessageTokens: number;
  toolCount: number;
  prefixMessageCount: number;
}

export function computeCachePrefixFingerprint(input: CachePrefixInput): CachePrefixFingerprint {
  const hasher = createHash("sha256");
  hasher.update(CACHE_PREFIX_FINGERPRINT_VERSION);
  // 模型身份放在最前面：换 provider/model 直接换指纹。
  hasher.update("\u0000model\u0000");
  hasher.update(input.model.providerId);
  hasher.update("\u0000");
  hasher.update(input.model.modelId);

  let stableSystemTokens = 0;
  let stableSystemCount = 0;
  for (let index = 0; index < input.messages.length; index += 1) {
    const message = input.messages[index]!;
    // 缓存只覆盖前导 system；中途公告即使带长 TTL 也不是前缀，不能逐步重扫长历史。
    if (message.role !== "system") break;
    if (!isStableSystemMessage(input.messages, index)) continue;
    const content = messageContentText(message.content);
    stableSystemTokens += estimateTokens(content);
    stableSystemCount += 1;
    hasher.update("\u0000system\u0000");
    // 修复原因（2026-12-28）：稳定段同文但缓存作用域不同不能共用基线；标记不是正文，不计入 token。
    hasher.update(stableStringify(message.cacheControl ?? null));
    hasher.update("\u0000");
    hasher.update(content);
  }
  // 长度封口：避免「两段拼接 == 另一段」这类边界歧义。
  hasher.update(`\u0000system-count:${stableSystemCount}`);

  let toolTokens = 0;
  for (const tool of input.tools) {
    const serialized = stableStringify({
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: tool.inputSchema,
      strict: tool.strict === true,
      providerNative: tool.providerNative,
    });
    toolTokens += estimateTokens(serialized);
    hasher.update("\u0000tool\u0000");
    hasher.update(serialized);
  }
  hasher.update(`\u0000tool-count:${input.tools.length}`);

  const headMessages = collectCachePrefixHeadMessages(input.messages);
  // 调用 ID、块结构与字段名属于指纹，不是正文预算。复用 compact 逐条计算 reasoning 与参数。
  const prefixMessageTokens = estimateMessageTokens(headMessages);
  for (const message of headMessages) {
    const content = messageContentText(message.content);
    hasher.update("\u0000message\u0000");
    hasher.update(message.role);
    hasher.update("\u0000");
    hasher.update(content);
    if (message.toolCallId !== undefined) {
      // 同文回执可能对应不同调用。只把配对身份写入指纹，不把 ID 或工具名算作结果正文。
      hasher.update("\u0000tool-result\u0000");
      hasher.update(stableStringify([message.toolCallId, message.toolName]));
    }
    // 单个参数的 getter 异常不能抹掉整批调用身份；逐项写入也避免再次转义超长参数。
    for (const call of message.toolCalls ?? []) {
      hasher.update("\u0000tool-call\u0000");
      hasher.update(stableStringify([call.id, call.name]));
      hasher.update("\u0000");
      hasher.update(stableStringify(call.input));
    }
  }
  hasher.update(`\u0000message-count:${headMessages.length}`);

  return {
    providerId: input.model.providerId,
    modelId: input.model.modelId,
    fingerprint: hasher.digest("hex").slice(0, FINGERPRINT_HEX_LENGTH),
    expectedCacheableTokens: stableSystemTokens + toolTokens + prefixMessageTokens,
    stableSystemTokens,
    toolTokens,
    prefixMessageTokens,
    toolCount: input.tools.length,
    prefixMessageCount: headMessages.length,
  };
}

/**
 * 判定一条消息是否属于 stable system 前缀。口径与 builder 的装配顺序对齐：
 * - `cacheControl.ttl === "1h"`：builder 的 stable body（identity / 自定义 prompt /
 *   workflow persona 都在这里）；
 * - 带 cacheControl 但没有 1h：dynamic system 段，不进稳定指纹；
 * - 完全没有 marker：只有整条请求的第一条（CLI 前缀）按稳定段处理；对话中途注入的
 *   无 marker system reminder 是动态内容，不能算进前缀。
 */
function isStableSystemMessage(messages: readonly ModelInputMessage[], index: number): boolean {
  const message = messages[index];
  if (!message || message.role !== "system") return false;
  if (message.cacheControl?.ttl === "1h") return true;
  if (message.cacheControl) return false;
  return index === 0;
}

function collectCachePrefixHeadMessages(
  messages: readonly ModelInputMessage[],
): readonly ModelInputMessage[] {
  const head: ModelInputMessage[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    head.push(message);
    if (head.length >= CACHE_PREFIX_HEAD_MESSAGE_LIMIT) break;
  }
  return head;
}

function messageContentText(content: ModelInputMessage["content"]): string {
  return typeof content === "string" ? content : stableStringify(content);
}

/**
 * 确定性序列化：对象键排序后再输出，保证同一语义对象在不同构造顺序下哈希一致。
 * 只用于指纹输入（schema / 消息块），不承担持久化职责。
 */
function stableStringify(value: unknown): string {
  try {
    return JSON.stringify(sortForHashing(value));
  } catch {
    // 观测不负责校验工具入参。异常 getter 等不能让指纹路径阻断请求，也不记录原值。
    return "[unserializable]";
  }
}

function sortForHashing(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === "bigint") return `[bigint:${value}]`;
  if (value === null || typeof value !== "object") {
    // undefined / function / symbol 在 JSON 里等价于缺席；统一成 null 以免结果依赖出现位置。
    if (value === undefined || typeof value === "function" || typeof value === "symbol") {
      return null;
    }
    return value;
  }
  if (seen.has(value)) return "[circular]";
  // 只把当前祖先链上的对象视为环。共享同一参数对象与逐条构造等价，不应产生不同指纹。
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => sortForHashing(item, seen));
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(record).sort()) {
      const next = record[key];
      if (next === undefined) continue;
      sorted[key] = sortForHashing(next, seen);
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}
