// ============================================================
// Tool Intent - executor 侧的集中校验
// ============================================================
// 规格：docs/specs/desktop-agent-evolution.md §5 Wave 0.1。规则（哪些工具必须给 intent、字段怎么
// 归一化）在 `@zcode/contracts` 的 `tools/intent.ts`；这里只负责把它接到 executor 的生命周期上：
// 生成可回灌模型的结构化错误，并把归一化后的 `intent` 交给 ToolCallStarted 载荷。
//
// 为什么不在 handler 里做：内置工具约 50 个、MCP 工具数量随 server 变化，逐个声明的结果必然是
// 有的工具校验、有的漏掉。executor 是所有工具（含 MCP 代理）的唯一必经入口，一处校验即全覆盖，
// 也不需要改写任何 MCP server 的 schema。

import {
  CoreErrorType,
  createCoreError,
  inspectToolIntent,
  withToolIntentSchema,
} from "@zcode/contracts";
import type { ToolEntry } from "./types.js";

const MISSING_TOOL_INTENT_CODE = "missing_intent";

/**
 * provider 契约里的 `intent` 投影（Wave 0.1）。
 *
 * 三个事实一次定死：声明了 `requiresIntent` 的工具必填、其余只读/协议工具可选（补字段但不进
 * required）、`strict` 契约只能在必填时补（Anthropic constrained decoding 不接受可选属性）。
 * 返回新对象，不碰工具的共享 schema 常量。
 *
 * registry 投影整份契约时用一次，模型级投影（`resolveModelContract` 换掉 inputSchema）之后再补一次：
 * 否则换过 schema 的工具会从 provider 视野里丢掉 `intent`，而执行期仍按声明拒收。
 */
export function projectToolIntentSchema(
  schema: ToolEntry["inputSchema"],
  options: { required: boolean; strict?: boolean | undefined },
): ToolEntry["inputSchema"] {
  if (options.strict === true && !options.required) return schema;
  return withToolIntentSchema(schema, { required: options.required });
}

export interface ToolIntentCheck {
  /** 摘掉 `intent` 之后的执行入参；校验失败时是原样输入。 */
  input: unknown;
  intent?: string;
  error?: Error;
}

/**
 * 读取并校验一次模型调用的 `intent`。
 *
 * 是否必填只看工具契约的显式声明（`metadata.requiresIntent`）——与 registry 投影给 provider 的
 * `required` 是同一个字段，校验条件不会和模型看到的契约漂移。内置写/执行工具与 MCP 代理声明为
 * true，只读与协议类工具不声明（intent 仍是可接受的可选字段）。
 *
 * 失败只返回可恢复错误（`recoverable: true`）：模型补一句话就能重试，不能让它把工具调用打成
 * 未处理异常。错误正文由 contracts 的常量给出，保证与 schema 描述同一套措辞。
 */
export function checkToolIntent(
  input: unknown,
  entry: ToolEntry,
  toolCallId: string,
): ToolIntentCheck {
  const inspection = inspectToolIntent(input, {
    required: entry.metadata.requiresIntent === true,
  });

  if (inspection.status === "invalid") {
    return {
      input,
      error: createCoreError(CoreErrorType.ToolExecutionFailed, inspection.message, {
        context: {
          code: inspection.reason === "missing" ? MISSING_TOOL_INTENT_CODE : "invalid_intent",
          field: "intent",
          toolCallId,
          toolName: entry.metadata.name,
        },
        recoverable: true,
        retryable: true,
      }),
    };
  }

  return inspection.intent === undefined
    ? { input: inspection.input }
    : { input: inspection.input, intent: inspection.intent };
}
