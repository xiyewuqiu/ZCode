// 技能与指令文件的条目（名字与元数据大小）。类别大小按请求里公告的真实文本计，这里只出明细。
import { join } from "node:path";
import { normalizedInstructionSources } from "../../context/sections/request-user-context.js";
import { estimateTokens } from "../../context/utils.js";
import {
  formatProjectMemoryIndexContent,
  MEMORY_INDEX_FILE_NAME,
} from "../../memory/index-content.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { ContextCompositionNamedSize } from "./classifier.js";

export function collectContextCompositionItems(
  runtime: AgentRuntimeInternal,
  /**
   * 调用方已算好的技能明细（`buildSkillUsageDetails()` 的结果）。改前本函数每次都重新调用
   * `buildSkillUsageDetails()`，而 `buildContextUsageSnapshot` 自己也要一份——同一份技能
   * 清单被打包两次（每个技能都要拼一次正文并重扫一遍 CJK 字符）。实测 30 个中文技能下
   * 每次请求多花约 82µs。传入后直接复用，输出不变。
   */
  preselectedSkillDetails?: readonly { name: string; chars: number; tokens: number }[],
): {
  skillItems: ContextCompositionNamedSize[];
  instructionItems: ContextCompositionNamedSize[];
} {
  const skillSource = preselectedSkillDetails ?? runtime.buildSkillUsageDetails();
  return {
    skillItems: skillSource.map((skill) => ({
      name: skill.name,
      chars: skill.chars,
      tokens: skill.tokens,
    })),
    instructionItems: collectInstructionItems(runtime),
  };
}

function collectInstructionItems(runtime: AgentRuntimeInternal): ContextCompositionNamedSize[] {
  const instructions = runtime.contextSourceSnapshot?.userInstructions;
  const items: ContextCompositionNamedSize[] = instructions
    ? normalizedInstructionSources(instructions)
        .filter((source) => source.content.trim().length > 0)
        .map((source) => sizedItem(source.filePath || source.fileName, source.content))
    : [];
  if (runtime.memoryRoot && runtime.memoryIndexContent !== undefined) {
    const formatted = formatProjectMemoryIndexContent(runtime.memoryIndexContent);
    if (formatted)
      items.push(sizedItem(join(runtime.memoryRoot, MEMORY_INDEX_FILE_NAME), formatted));
  }
  return items;
}

function sizedItem(name: string, content: string): ContextCompositionNamedSize {
  return { name, chars: content.length, tokens: estimateTokens(content) };
}
