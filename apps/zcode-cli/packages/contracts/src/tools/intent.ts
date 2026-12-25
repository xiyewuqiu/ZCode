// ============================================================
// Tool Intent - shared `intent` field on every tool input
// ============================================================
// 规格：docs/specs/desktop-agent-evolution.md §5 Wave 0.1（工具调用强制 `intent`，含 MCP）。
// 对照 jcode `crates/jcode-tool-core/src/lib.rs:23-70`：schema 里的 `intent` 由公共函数统一补，
// 不要求每个工具自己写一遍，convert 到 provider 定义时集中应用。
//
// 为什么放在 contracts：schema 补全（registry 投影给 provider）与执行入口的校验/归一化
// （core 的 executor，含 MCP 工具）必须用同一条「哪些工具需要 intent」的规则，否则模型看到的
// 契约和实际会被拒的条件会漂移。

import type { JsonSchema } from "../model/index.js";
import { isWorldTouchingToolCall, type ToolSideEffectScope } from "./contract.js";

/** 模型参数里承载「这次调用为什么发生」的字段名。 */
export const TOOL_INTENT_FIELD_NAME = "intent";

/**
 * 字段说明。它出现在每个工具的 inputSchema 里（每个请求都要付这份成本），所以只写模型需要知道的：
 * 它进活动流、用于并发编辑冲突告警，写/执行类工具必须给。
 */
export const TOOL_INTENT_PROPERTY_DESCRIPTION =
  "One short sentence: what this call is for and which files or resources it touches. " +
  "Required for tools that modify the workspace or execute commands — it is shown in the activity stream " +
  "and used to warn about conflicting concurrent edits. Keep it to the goal, not the mechanics.";

/** 缺 intent 时给模型的错误正文。短、可执行：说清缺什么、怎么写、为什么。 */
export const MISSING_TOOL_INTENT_MESSAGE =
  'Missing required "intent": add one short sentence describing why this call is needed and what it touches ' +
  "(it feeds the activity stream and conflict warnings), then retry the same call.";

/** intent 不是字符串时的错误正文。 */
export const INVALID_TOOL_INTENT_MESSAGE = 'Tool input field "intent" must be a string.';

export interface ToolIntentRequirementCapability {
  readOnly?: boolean | undefined;
  sideEffectScope?: ToolSideEffectScope | undefined;
}

/**
 * 能力层面的「这个工具该不该强制 intent」：会读/写外部世界的非只读工具（写文件、改工作区、跑命令、
 * 调用外部 MCP）。
 *
 * 只读工具（Read/Grep/Glob/WebFetch…）以及只服务协议的工具（`session` / `userInteraction`，
 * 例如 TaskStop、SubmitResult）不在此列：它们不产生需要冲突告警的副作用，多要一个字段只是每轮
 * 请求的固定成本。范围缺席按「会碰外部世界」处理——与 `isWorldTouchingToolCall` 的保守方向一致。
 *
 * 强制与否**不是**由这个函数现算，而是由工具契约显式声明的 `metadata.requiresIntent`（内置写/执行
 * 工具与 MCP 代理声明为 true）。这个函数是生产者侧的默认依据，也是契约测试用来防止「新写工具忘记
 * 声明」的判据——两处读同一条规则，模型看到的 required 与执行期真正会拒的条件不会漂移。
 */
export function isToolIntentRequired(capability: ToolIntentRequirementCapability): boolean {
  if (capability.readOnly === true) return false;
  return isWorldTouchingToolCall(capability);
}

/**
 * 给 provider 可见的 inputSchema 补上 `intent` 属性，并按需加入 `required`。
 *
 * 返回新对象（properties / required 也是新的），调用方可以安全地对同一个共享 schema 反复投影：
 * 内置工具的 schema 常量是模块级单例，绝不能被就地改写。非 object 形状的 schema 原样返回。
 */
export function withToolIntentSchema(
  schema: JsonSchema,
  options: { required: boolean },
): JsonSchema {
  const looksObjectShaped =
    schema.type === "object" ||
    schema.type === undefined ||
    (Array.isArray(schema.type) && schema.type.includes("object"));
  if (!looksObjectShaped) return schema;
  // required 存在但不是数组：形状不认识，宁可不动，也不要把它改成我们自己造的形状。
  if (schema.required !== undefined && !Array.isArray(schema.required)) return schema;

  const properties = isRecord(schema.properties) ? schema.properties : {};
  const nextProperties: Record<string, unknown> = Object.hasOwn(
    properties,
    TOOL_INTENT_FIELD_NAME,
  )
    ? properties
    : {
        ...properties,
        [TOOL_INTENT_FIELD_NAME]: {
          type: "string",
          description: TOOL_INTENT_PROPERTY_DESCRIPTION,
        },
      };

  const required = Array.isArray(schema.required)
    ? schema.required.filter((value): value is string => typeof value === "string")
    : [];
  const nextRequired =
    options.required && !required.includes(TOOL_INTENT_FIELD_NAME)
      ? [...required, TOOL_INTENT_FIELD_NAME]
      : required;

  return {
    ...schema,
    properties: nextProperties,
    ...(nextRequired.length > 0 ? { required: nextRequired } : {}),
  };
}

export type ToolIntentInspection =
  | { status: "ok"; input: unknown; intent: string | undefined }
  | { status: "invalid"; reason: "missing" | "invalid"; message: string };

/**
 * 从模型入参里读出并规整 `intent`，同时把字段从入参里摘掉。
 *
 * 摘掉是刻意的：内置工具的 zod runtime schema 与第三方 MCP server 的 schema 都不认识这个字段
 * （MCP server 常用 `additionalProperties: false`），intent 只是 ZCode 的调用元数据，不该进入
 * handler 或上游 server。这也是「集中校验」的一半——归一化后下游只看得到同一份执行入参。
 *
 * input 是 JSON 字符串时先按对象解析（部分 adapter / hook 路径会这么传）；解析失败就原样放行，
 * 交给既有的「入参不是合法 JSON」路径报错，不在这里造第二种错误。
 */
export function inspectToolIntent(
  input: unknown,
  options: { required: boolean },
): ToolIntentInspection {
  const candidate = parseJsonObjectInput(input);
  if (!isRecord(candidate)) return { status: "ok", input, intent: undefined };
  if (!Object.hasOwn(candidate, TOOL_INTENT_FIELD_NAME)) {
    return options.required
      ? { status: "invalid", reason: "missing", message: MISSING_TOOL_INTENT_MESSAGE }
      : { status: "ok", input, intent: undefined };
  }

  const raw = candidate[TOOL_INTENT_FIELD_NAME];
  if (typeof raw !== "string") {
    return { status: "invalid", reason: "invalid", message: INVALID_TOOL_INTENT_MESSAGE };
  }

  const intent = raw.trim();
  // 复制一份再删键：不改调用方传进来的对象（hook/权限链可能还持有同一个引用）。
  const rest = { ...candidate };
  delete rest[TOOL_INTENT_FIELD_NAME];
  // 保留入参的原始表示：JSON 字符串进来就 JSON 字符串出去。
  // 否则没有 intent 的字符串入参会被悄悄换成对象，期望字符串的 handler/上游 server 行为会漂移。
  const restInput = typeof input === "string" ? JSON.stringify(rest) : rest;
  if (intent.length === 0) {
    return options.required
      ? { status: "invalid", reason: "missing", message: MISSING_TOOL_INTENT_MESSAGE }
      : { status: "ok", input: restInput, intent: undefined };
  }
  return { status: "ok", input: restInput, intent };
}

function parseJsonObjectInput(input: unknown): unknown {
  if (typeof input !== "string") return input;
  try {
    return JSON.parse(input);
  } catch {
    return input;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
