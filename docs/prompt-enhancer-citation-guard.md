# Prompt Enhancer 引用证据守卫（Phase 1）

## 状态

- 范围：只处理 Prompt Enhancer 最终文本的引用证据，不改变检索、索引、协议与工具集。
- 基线：当前脏工作区；不重置已有在途改动，不恢复已删除的索引模块。
- 代码入口：`packages/context-engine/src/promptEnhancerCore.ts`。

## 背景

系统指令已经要求“只引用实时上下文/代码锚点/历史演进中真实出现的路径、符号和行号”
（`promptEnhancerCore.ts` 的 Fast / Agentic 指令），但此前没有确定性执行：
模型仍可在最终文本里写 `@src/does-not-exist.ts:9-10`，或引用一个从未检索到的行区间。

本阶段把这条约束从“提示词要求”变成“代码校验”，并保持 `done.text` 作为权威结果
（见 `packages/shared/src/context-engine.ts` 的 `PromptEnhanceStreamEvent` 注释）。

## 证据模型

`EnhanceEvidenceTracker` 新增：

- `groundedRanges: Map<string, Array<{ start: number; end: number }>>`
  - key 为规范化工作区相对路径（统一 `/`）。
  - 记录初始锚点、`search_symbols` 命中、`trace_references` 定义/调用点、
    `read_symbol_slice` 实际读取区间、用户 `selection` 区间。
- `groundedUrls: Set<string>`
  - 记录已验证检索片段/切片/引用点中出现过的 URL，只存 URL，不存正文。

两端适配器提供原工作区的能力；`packages/context-engine/src/promptEnhancerEvidence.ts` 统一登记证据，`promptEnhancerRun.ts` 在生成和终稿交付边界复核。

## 守卫规则

纯函数 `guardEnhanceCitations`：

1. 只处理 fenced code block 之外的文本；代码块原样保留。
2. 引用 token：`@path`、`path:start-end`、`` `path:start-end` ``。
3. 路径规范化：去掉 `@`、反引号、`./`，`\` 统一为 `/`。
4. 行区间命中已记录区间（允许子区间）→ 保留原样。
5. 文件已验证但区间未记录 → 降级为 `@path`，删除行号。
6. 文件未验证、但属于用户显式提供（`focusFiles` / `selection` / `diagnostics` /
   `draft` 中的路径）→ 降级为 `@path`，删除行号；不凭空升级为已验证区间。
7. 文件完全未出现 → 去掉 `@` 和行号，保留纯文本路径与正文。
8. 未验证的外部链接：
   - markdown 链接保留 label，移除未验证的 destination；
   - 裸 URL 替换为 `[unverified external link removed]`；
   - 请求输入或已验证片段中出现过的 URL 视为允许。
9. 不删除正文、不改写代码块、不做短语级黑名单。

## metadata

`PromptEnhanceResultMetadata` 新增可选字段：

- `strippedCitationCount`：被降级/移除的未验证引用数量。
- `strippedExternalUrlCount`：被移除的未验证外部链接数量。

当前 Host/CLI 在 `done` 中写入真实计数（包括 0）；旧端缺省时为未知。修复原因（2026-12-27）：末帧预览监听器也可撤权，必须按复核后的 tracker 对原始候选重新裁决，不能沿用预览阶段的计数或对已剥离文本二次计数。

## 守卫同时作为循环控制器（M6）

- `guardEnhanceCitations` 的返回值新增 `strippedCitations`（规范化路径 + 模型声称的行区间）；
  守卫本身仍是确定性的最终裁决，既有计数语义不变。
- 服务层（Host 与 CLI）在 agentic 探索阶段收到"模型宣布完成"的候选文本时先探测一次守卫：
  若有引用会被剥掉，就用 `buildEnhanceCitationRecoveryInstruction` 把这些精确路径交回模型
  多花一跳核实，再进入最终合成。最终守卫仍然执行，正常路径下 `strippedCitationCount` 为 0。
- 预算：补充检索最多一次（`citationRecoveryUsed`），避免把"引用不实"变成无限重试。

## 流式语义

- `delta` 仍是真流式增量（服务侧按 ~16ms 合并成帧）；守卫在"候选完成文本"上探测一次，
  并在最终合成后对 `done.text` 再执行一次。
- `done.text` 是权威结果：Desktop 的 `usePromptEnhance` 与 CLI 的 `enhance-command`
  都用 `done.text` 作为最终正文；桌面端增强期间只更新只读预览，`done` 时才写编辑器。
- 因此中间态（预览里）可能短暂包含未验证引用，最终结果不会。

## 验收

- `apps/zcode-cli/packages/cli/tests/prompt-enhancer-v2.test.ts`
  - 合法区间保留、子区间保留；
  - 伪造路径不再以 `@path:line` 出现；
  - 已记录文件、未记录区间降级为 `@path`；
  - fenced code block 不变；
  - 未验证 URL 移除；
  - `done.text` 与 metadata 计数正确。
- 回归：
  - `apps/zcode-cli/packages/core/tests/workspace-generate-text-streaming.test.ts`
  - `apps/zcode-cli/packages/core/tests/explore-tools.test.ts`
  - `apps/zcode-cli/packages/core/tests/subagent-explore.test.ts`

## 非目标

- 不把 anysearch / WebSearch / MCP 检索接入增强主链路。
- 不改 `chooseEnhanceStrategy`、`AGENTIC_ENHANCE_CONTEXT_TOOLS` 或工具预算常数。
- 不改 `indexer.ts`、`imports.ts`、`extract/*`、`lineage/*`。
- 不做外部来源的自动抓取；显式外部证据通道见 `docs/prompt-enhancer-external-evidence.md`（Phase 2，已实现）。

## 回滚

单提交即可回滚：删除两处 `guardEnhanceCitations` 调用、`groundedRanges` /
`groundedUrls` 字段与两个可选 metadata 字段即可恢复原行为；无数据库或协议迁移。
