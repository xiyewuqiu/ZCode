import { markUnparsedToolInput, type Logger } from "@zcode/contracts";
import { parseToolArgumentsJson, type ToolArgumentsRepair } from "./tool-arguments-json.js";

interface NormalizeModelToolInputOptions {
  logger?: Logger;
  source: "generateText" | "streamText";
  toolName?: string;
}

export function normalizeModelToolInput(
  input: unknown,
  options: NormalizeModelToolInputOptions,
): unknown {
  if (input === undefined) {
    return {};
  }
  if (input === null) {
    // 上游会先把合法 JSON 字面量 "null" 解析成原生 null；
    // 这里必须与 string parse-null 使用相同恢复语义，且不能伪造原始长度。
    warnAndRecoverMalformedToolInput(new TypeError("Model tool input must not be null"), options, {
      inputType: "null",
    });
    return {};
  }
  if (typeof input !== "string") {
    // 兼容网关可能直接把 arguments 下发成对象（已经解析过）；对象按原样进入工具 schema。
    return input;
  }
  // 只含空白与空串一样是“没给参数”，不按解析失败处理（否则同类输入一个报缺参、一个报无法解析 JSON）。
  if (input.trim().length === 0) {
    return {};
  }

  const parsed = parseToolArgumentsJson(input);
  if (!parsed.ok) {
    // 修复原因：兼容网关会把带未转义反斜杠、裸换行、围栏或尾部垃圾的参数原样转发。
    // 本地有界修复（tool-arguments-json.ts）失败后仍返回带标记的 {}，由 executor 报解析错误、
    // 不执行工具；标记不进 JSON，provider 历史与持久化仍是 {}
    // （docs/model-tool-call-validation.md「Malformed tool input JSON」）。
    // 日志只记录 parse 位置与尝试过的修复，不写参数原文（可能含用户数据）。
    warnAndRecoverMalformedToolInput(
      new SyntaxError("Tool arguments are not valid JSON"),
      options,
      {
        inputLength: input.length,
        ...(parsed.position !== undefined ? { parseErrorPosition: parsed.position } : {}),
        repairsAttempted: parsed.repairs,
        truncated: parsed.truncated,
      },
      "unparsed_marker",
    );
    return markUnparsedToolInput(input);
  }

  const normalizedInput = parsed.value;
  if (normalizedInput === null) {
    // JSON null 虽然语法合法，但不能表示工具参数。降级为空对象，让既有工具 schema 决定后续结果。
    warnAndRecoverMalformedToolInput(new TypeError("Model tool input must not be null"), options, {
      inputLength: input.length,
    });
    return {};
  }
  if (parsed.repairs.length > 0) {
    options.logger?.warn("Model tool input JSON repaired locally", {
      event: "model.tool_input.repaired",
      inputLength: input.length,
      module: "adapters.model.tool-input-normalization",
      repairs: parsed.repairs,
      source: options.source,
      status: "completed",
      toolName: options.toolName,
    });
  }
  return normalizedInput;
}

/**
 * `recovery` 区分两种恢复：`unparsed_marker` 是 JSON 解析失败、返回带标记的 `{}`（executor 报解析错误）；
 * `empty_object` 是 `null`、返回普通 `{}`（走 schema）。看日志时据此区分。
 */
function warnAndRecoverMalformedToolInput(
  error: unknown,
  options: NormalizeModelToolInputOptions,
  inputContext: {
    inputLength: number;
    /** JSON.parse 报告的位置；不记录参数原文。 */
    parseErrorPosition?: number;
    repairsAttempted?: ToolArgumentsRepair[];
    truncated?: boolean;
  } | { inputType: "null" },
  recovery: "empty_object" | "unparsed_marker" = "empty_object",
): void {
  options.logger?.warn("Model tool input JSON normalization failed", {
    event: "model.tool_input.normalize_failed",
    ...inputContext,
    module: "adapters.model.tool-input-normalization",
    parseErrorType: parseErrorType(error),
    recovery,
    source: options.source,
    status: "failed",
    toolName: options.toolName,
  });
}

function parseErrorType(error: unknown): string {
  return error instanceof Error && error.name ? error.name : typeof error;
}
