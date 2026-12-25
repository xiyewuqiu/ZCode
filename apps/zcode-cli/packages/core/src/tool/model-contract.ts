import type { ModelToolContract } from "@zcode/contracts";
import { projectToolIntentSchema } from "./tool-intent.js";
import type { ToolEntry, ToolExecutionModelContext } from "./types.js";

export function resolveToolEntryModelContract(
  entry: ToolEntry,
  context: ToolExecutionModelContext,
): ToolEntry {
  const projection = entry.resolveModelContract?.(context);
  if (!projection) return entry;
  return {
    ...entry,
    ...(projection.inputSchema ? { inputSchema: projection.inputSchema } : {}),
    metadata: {
      ...entry.metadata,
      ...(projection.description !== undefined ? { description: projection.description } : {}),
    },
  };
}

export function projectToolModelContract(
  contract: ModelToolContract,
  entry: ToolEntry | undefined,
  context: ToolExecutionModelContext,
): ModelToolContract {
  if (!entry) return contract;
  const projection = entry.resolveModelContract?.(context);
  if (!projection) return contract;
  return {
    ...contract,
    ...(projection.description !== undefined ? { description: projection.description } : {}),
    // Wave 0.1：模型投影换掉了 inputSchema 时要重新补 `intent`。否则 provider 契约里没有这个字段，
    // 执行期却仍按 `metadata.requiresIntent` 拒收——模型看不到却必须填。
    ...(projection.inputSchema
      ? {
          inputSchema: projectToolIntentSchema(projection.inputSchema, {
            required: entry.metadata.requiresIntent === true,
            strict: entry.strict,
          }),
        }
      : {}),
  };
}
