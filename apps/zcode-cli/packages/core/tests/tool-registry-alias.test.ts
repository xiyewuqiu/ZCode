import { describe, expect, it } from "vitest";
import { builtInTools, registerBuiltInTools } from "../src/tool/handlers/index.js";
import { claimToolRegistry, createToolRegistry, readonlyBuiltInDefinition } from "../src/tool/registry.js";
import type { ToolEntry } from "../src/tool/types.js";

describe("ToolRegistry aliases", () => {
  it("does not let a newly registered alias shadow an existing canonical tool", () => {
    const registry = createToolRegistry();
    const existingCanonical = createEntry("mcp__computer_use__open_application");
    const officialTool = createEntry("mcp__computer-use__open_application", [
      "mcp__computer_use__open_application",
    ]);

    registry.register(existingCanonical);
    registry.register(officialTool);

    expect(registry.get("mcp__computer_use__open_application")).toBe(existingCanonical);
    expect(registry.get("mcp__computer-use__open_application")).toBe(officialTool);
  });

  it("lets a later canonical registration displace an older alias with the same name", () => {
    const registry = createToolRegistry();
    const officialTool = createEntry("mcp__computer-use__open_application", [
      "mcp__computer_use__open_application",
    ]);
    const laterCanonical = createEntry("mcp__computer_use__open_application");

    registry.register(officialTool);
    registry.register(laterCanonical);

    expect(registry.get("mcp__computer_use__open_application")).toBe(laterCanonical);
    expect(registry.get("mcp__computer-use__open_application")).toBe(officialTool);
  });
});

describe("只读内置工具目录与 provider 元数据", () => {
  function registryFor(options: Parameters<typeof registerBuiltInTools>[1]) {
    const registry = createToolRegistry();
    registerBuiltInTools(registry, options);
    return registry;
  }

  it("只共享冻结定义，不共享名单、别名或可修改的投影", () => {
    const main = registryFor({ includeAgent: true });
    const limited = registryFor({ allowedTools: ["Read", "TaskStop"] });
    expect(Object.isFrozen(builtInTools)).toBe(true);
    expect(limited.has("Agent")).toBe(false);
    expect(main.has("Agent")).toBe(true);
    const read = main.get("Read")!;
    expect(limited.get("Read")).toBe(read);
    for (const data of [
      read, read.metadata, read.inputSchema.properties, read.permission, read.permission.patternSources, read.resultBudget.preview,
      limited.get("TaskStop")!.aliases,
    ]) {
      expect(data).toBeDefined();
      expect(Object.isFrozen(data)).toBe(true);
    }
    expect(Reflect.set(read.permission, "needsApproval", true)).toBe(false);
    const mainTools = main.toContracts();
    const limitedTools = limited.toContracts();
    expect(mainTools).not.toBe(limitedTools);
    const projection = mainTools.find((tool) => tool.name === "Read")!;
    expect(limitedTools.find((tool) => tool.name === "Read")!.inputSchema).toBe(projection.inputSchema);
    expect(Object.isFrozen(projection.inputSchema.properties)).toBe(true);
    expect(projection.inputSchema.properties).toHaveProperty("intent");
    expect(read.inputSchema.properties).not.toHaveProperty("intent");
    limited.unregister("KillShell");
    expect(limited.has("KillShell")).toBe(false);
    expect(main.get("KillShell")).toBe(main.get("TaskStop"));
  });

  it("Runtime 只暴露冻结的内置校验入口，不允许改写另一份目录的解析行为", () => {
    const first = registryFor({ allowedTools: ["Read"] });
    const second = registryFor({ allowedTools: ["Read"] });
    claimToolRegistry(first, () => {});
    claimToolRegistry(second, () => {});
    const read = first.get("Read")!;
    expect(second.get("Read")).toBe(read);
    for (const parser of [read.runtimeInputSchema, read.runtimeOutputSchema]) {
      expect(Object.isFrozen(parser)).toBe(true);
      expect(parser).not.toHaveProperty("_zod");
      expect(Reflect.set(parser as object, "safeParse", () => ({ success: true }))).toBe(false);
    }
    const parser = second.get("Read")!.runtimeInputSchema as {
      safeParse(value: unknown): { success: boolean };
      parse(value: unknown): unknown;
    };
    expect(parser.safeParse({}).success).toBe(false);
    expect(parser.parse({ file_path: "sample.ts", limit: "3" })).toMatchObject({ limit: 3 });
    first.register(read);
    expect(first.get("Read")).toBe(read);
  });

  it("同一可变工具不能随预装或后续注册进入另一个 Runtime，失败不替换原路由", () => {
    const first = createToolRegistry();
    const second = createToolRegistry();
    const shared = createEntry("Local", ["Legacy"]);
    const local = createEntry("Local", ["Original"]);
    first.register(shared);
    second.register(shared);
    claimToolRegistry(first, () => {});
    expect(() => claimToolRegistry(second, () => {})).toThrow(/tool.*runtime/i);
    second.register(local, { silentDuplicateWarning: true });
    claimToolRegistry(second, () => {});
    expect(() => second.register(shared)).toThrow(/tool.*runtime/i);
    expect(second.get("Original")).toBe(local);
    expect(second.has("Legacy")).toBe(false);
    expect(first.get("Legacy")).toBe(shared);
  });

  it("共享插件工具声明不复用其他会话的发现端口门或禁用名单", () => {
    const tools = ["SearchPlugins", "SuggestPluginInstall"];
    const enabled = registryFor({ includePluginDiscovery: true, allowedTools: tools });
    const restricted = registryFor({
      includePluginDiscovery: true,
      allowedTools: tools,
      disallowedTools: ["SuggestPluginInstall"],
    });
    const offline = registryFor({ allowedTools: tools });
    expect(enabled.list()).toEqual(tools);
    expect(restricted.list()).toEqual(["SearchPlugins"]);
    expect(offline.toContracts()).toEqual([]);
    expect(restricted.toContracts()[0]).toBe(enabled.toContracts()[0]);
    restricted.unregister("SearchPlugins");
    expect(restricted.toContracts()).toEqual([]);
    expect(enabled.toContracts().map(({ name }) => name)).toEqual(tools);
  });

  it("重复封存和分支重注册不重建基础投影，单独撤销的别名可按声明恢复", () => {
    const registry = registryFor({ allowedTools: ["TaskStop"] });
    const entry = registry.get("TaskStop")!;
    const projection = registry.toContracts()[0]!;
    expect(projection.name).toBe("TaskStop");
    expect(Object.isFrozen(projection)).toBe(true);
    registry.unregister("KillShell");
    expect(registry.has("KillShell")).toBe(false);
    registry.register(readonlyBuiltInDefinition(entry), { silentDuplicateWarning: true });
    expect(registry.get("KillShell")).toBe(entry);
    expect(registry.toContracts()[0]).toBe(projection);
    expect(registryFor({ allowedTools: ["TaskStop"] }).toContracts()[0]).toBe(projection);
  });

  it("同名外部工具替换后立即使用其声明，不能沿用内置投影或缓存可变条目", () => {
    const registry = registryFor({ allowedTools: ["Read"] });
    const previous = registry.toContracts()[0]!;
    const base = registry.get("Read")!;
    const replacement = {
      ...base,
      metadata: { ...base.metadata, description: "external", requiresIntent: true },
    };
    registry.register(replacement, { silentDuplicateWarning: true });
    expect(registry.toContracts()[0]!.inputSchema.required).toContain("intent");
    replacement.metadata.description = "changed";
    expect(registry.toContracts()[0]!.description).toBe("changed");
    expect(previous.description).not.toBe("changed");
    registry.unregister("Read");
    expect(registry.toContracts()).toEqual([]);
  });

  it("按实际分支复用定义，分开同名的会话工具、授权门、后台与浏览器形态", () => {
    const options = {
      includeAgent: true, includeNodeRepl: true, includeBrowserUse: true,
      includeDynamicWorkflow: false, agentAlwaysBackground: false,
      sessionControlKind: "cli", embeddedSearchEnabled: true,
    } as const;
    const first = registryFor(options);
    const same = registryFor({ ...options });
    const different = registryFor({ includeAgent: true, includeNodeRepl: true, sessionControlKind: "app" });
    for (const name of ["Agent", "Task", "EnterPlanMode", "js", "Bash"]) {
      expect(first.get(name), name).toBeDefined();
      expect(first.get(name), name).toBe(same.get(name));
    }
    for (const name of ["ListSessions", "ReadSession"]) {
      expect(first.get(name), name).not.toBe(different.get(name));
    }
    expect(first.get("js")!.metadata.description).toContain("agent.browsers");
    expect(different.get("js")!.metadata.description).not.toContain("agent.browsers");
    expect(first.get("Agent")!.inputSchema.properties).toHaveProperty("run_in_background");
    expect(different.get("Agent")!.inputSchema.properties).not.toHaveProperty("run_in_background");
    expect(first.has("CreateWorkflow")).toBe(false);
    expect(first.has("Grep")).toBe(false);
    expect(first.toContracts().map((tool) => tool.name)).not.toContain("Task");
  });

  it("不为被过滤的 Bash 建变体；复制策略值并按最近使用淘汰，已登记条目仍可用", () => {
    const policy = { defaultTimeoutMs: 1_111, maxTimeoutMs: 9_999 };
    const bash = (defaultTimeoutMs: number) => registryFor({
      allowedTools: ["Bash"], bashTimeoutPolicy: { defaultTimeoutMs, maxTimeoutMs: 9_999 },
    }).get("Bash")!;
    const original = registryFor({ allowedTools: ["Bash"], bashTimeoutPolicy: policy }).get("Bash")!;
    policy.defaultTimeoutMs = 2_222;
    expect(original.resolveTimeoutBudgetMs?.({ command: "pwd" })).toBe(1_111);
    expect(bash(1_111)).toBe(original);
    const oldest = bash(3_000);
    const nextOldest = bash(3_001);
    for (let i = 2; i <= 30; i++) bash(3_000 + i);
    expect(bash(1_111)).toBe(original);
    registryFor({ allowedTools: ["Read"], bashTimeoutPolicy: policy });
    // 过滤不占位，重读 3000 后应淘汰 3001 而不是最先创建的 1111。
    expect(bash(3_000)).toBe(oldest);
    bash(1_111);
    bash(3_099);
    expect(bash(3_001)).not.toBe(nextOldest);
    expect(bash(1_111)).toBe(original);
    for (let i = 0; i < 32; i++) bash(4_000 + i);
    expect(bash(1_111)).not.toBe(original);
    expect(original.resolveTimeoutBudgetMs?.({ command: "pwd" })).toBe(1_111);
  });

  it("typed submit_result 隔离调用方嵌套 schema，不能污染下一位 actor", () => {
    const schema = { type: "object", properties: { value: { type: "string" } } };
    const actor = () => registryFor({
      allowedTools: ["submit_result"], includeSubmitResult: true, submitResultSchema: schema,
    }).toContracts()[0]!;
    const first = actor();
    schema.properties.value.type = "number";
    expect(first.inputSchema).toHaveProperty("properties.result.properties.value.type", "string");
    expect(actor().inputSchema).toHaveProperty("properties.result.properties.value.type", "number");
    expect(first.strict).toBe(true);
    expect(first.inputSchema.properties).not.toHaveProperty("intent");
  });
});

function createEntry(name: string, aliases?: readonly string[]): ToolEntry {
  const { permission, resultBudget, timeout, cancellation, trace, outputSchema } =
    builtInTools.find((entry) => entry.metadata.name === "Read")!;
  return {
    permission, resultBudget, timeout, cancellation, trace, outputSchema,
    aliases,
    capability: `test capability for ${name}`,
    handler: async () => ({ ok: true }),
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    metadata: {
      concurrentSafe: true,
      destructive: false,
      name,
      needsApproval: false,
      readOnly: true,
      riskLevel: "low",
      sideEffectScope: "none",
    },
  };
}
