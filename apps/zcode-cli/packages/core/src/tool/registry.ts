// ============================================================
// Tool Registry - Tool registration and lookup
// ============================================================

import { type ModelToolContract } from "@zcode/contracts";
import { projectToolIntentSchema } from "./tool-intent.js";
import type { ToolEntry, ToolMetadata } from "./types.js";

// -----------------------------------------------
// Tool Registry Interface
// -----------------------------------------------

export interface ToolRegistry {
  register(entry: ToolEntry, options?: ToolRegistryRegisterOptions): void;
  unregister(name: string): void;
  get(name: string): ToolEntry | undefined;
  has(name: string): boolean;
  list(): string[];
  getMetadata(name: string): ToolMetadata | undefined;
  toContracts(): ModelToolContract[];
}

export interface ToolRegistryRegisterOptions {
  silentDuplicateWarning?: boolean;
}

// -----------------------------------------------
// Tool Registry Implementation
// -----------------------------------------------

// 每个可变目录只能有一个所有者。弱键不保活目录，回调也不能强引用其 Runtime。
// 不能靠重注册覆盖旧实例：上个工作区未被覆盖的工具、别名和端口仍然可执行。
interface RegistryOwner {
  id: symbol;
  discardProjection: () => void;
}
const registryOwners = new WeakMap<ToolRegistry, RegistryOwner>();
// 外部 entry 可能闭包捕获端口，浅拷贝不能换掉执行上下文。只留身份，不从条目反向保活目录。
const externalOwners = new WeakMap<ToolEntry, symbol>();

function assertExternalOwner(entry: ToolEntry, id: symbol): void {
  const previous = externalOwners.get(entry);
  if (previous && previous !== id) {
    throw new Error(`Tool ${entry.metadata.name} already belongs to another runtime; provide a fresh entry`);
  }
}

/** @internal 装配时认领一次；只通知本目录的基础投影失效，不发布批次级上下文事件。 */
export function claimToolRegistry(registry: ToolRegistry, discardProjection: () => void): void {
  if (registryOwners.has(registry)) {
    throw new Error("Tool registry already belongs to a runtime; provide a fresh registry per runtime");
  }
  const id = Symbol();
  // 先核对整批再认领，冲突不能把注入目录或前面的自定义工具留在半认领状态。
  const external: ToolEntry[] = [];
  for (const name of registry.list()) {
    const entry = registry.get(name);
    if (!entry || builtInContracts.has(entry)) continue;
    assertExternalOwner(entry, id);
    external.push(entry);
  }
  for (const entry of external) externalOwners.set(entry, id);
  registryOwners.set(registry, { id, discardProjection });
}

// 只为内置目录亲自封存的定义缓存投影。外部条目即使同名、甚至只冻结了外壳，也不能
// 借用另一份权限声明。变体被淘汰、目录销毁后，弱键不阻止回收。
interface BuiltInDefinition {
  canonical: ToolEntry;
  runtimeView?: ToolEntry;
  contract?: ModelToolContract;
}
const builtInContracts = new WeakMap<ToolEntry, BuiltInDefinition>();
const frozenDeclarationData = new WeakSet<object>();

function freezeDeclaration<T>(value: T): T {
  if (value !== null && typeof value === "object" && !frozenDeclarationData.has(value)) {
    frozenDeclarationData.add(value);
    Object.freeze(value);
    for (const child of Object.values(value)) freezeDeclaration(child);
  }
  return value;
}

/** 仅用于内置目录的静态声明。保留 canonical entry 身份，避免 handler/测试里的注册引用漂移。 */
export function readonlyBuiltInDefinition(entry: ToolEntry): ToolEntry {
  // 同一静态声明可能同时作为默认项和变体返回，重复封存不能重置已构造的投影。
  if (builtInContracts.has(entry)) return entry;
  // Zod runtime schema 可能在 parse 时写内部缓存，不能递归冻结；它仍然只由工具入口读取。
  for (const value of [
    entry.metadata,
    entry.inputSchema,
    entry.outputSchema,
    entry.providerNative,
    entry.permission,
    entry.resultBudget,
    entry.timeout,
    entry.cancellation,
    entry.trace,
    entry.aliases,
  ]) {
    freezeDeclaration(value);
  }
  Object.freeze(entry);
  builtInContracts.set(entry, { canonical: entry });
  return entry;
}

function readonlyParser(schema: unknown): unknown {
  if (schema === undefined) return undefined;
  if (!schema || typeof schema !== "object" || !("safeParse" in schema) || typeof schema.safeParse !== "function") {
    throw new TypeError("Built-in tool runtime schema must support safeParse");
  }
  return Object.freeze({
    safeParse: schema.safeParse.bind(schema),
    ...("parse" in schema && typeof schema.parse === "function" ? { parse: schema.parse.bind(schema) } : {}),
  });
}

function runtimeToolView(entry: ToolEntry): ToolEntry {
  const definition = builtInContracts.get(entry);
  if (!definition) return entry;
  if (definition.runtimeView) return definition.runtimeView;
  // 冻结 entry 本身挡不住调用方替换 Zod.safeParse。只暴露已绑定的解析入口，不改原 schema，
  // 也不保存模型上下文；Read 的 PDF 分支同样返回共享 JSON，须在其被投影时保护嵌套字段。
  const resolve = entry.resolveModelContract;
  const view: ToolEntry = Object.freeze({
    ...entry,
    runtimeInputSchema: readonlyParser(entry.runtimeInputSchema),
    runtimeOutputSchema: readonlyParser(entry.runtimeOutputSchema),
    ...(resolve ? {
      resolveModelContract: (context: Parameters<typeof resolve>[0]) => {
        const projection = resolve(context);
        freezeDeclaration(projection.inputSchema);
        return projection;
      },
    } : {}),
  });
  definition.runtimeView = view;
  builtInContracts.set(view, definition);
  return view;
}

interface RegistryIndex {
  tools: Map<string, ToolEntry>;
  aliases?: Map<string, string>;
}

// 常驻进程只弱记最近几种已通过全部门的索引，不缓存配置、注册回调或 Runtime。
// 比较实际定义而非工具名：同名的 Bash、Agent、会话控制工具可能对应另一份策略。
const MAX_INITIAL_INDEXES = 4;
const initialIndexes: WeakRef<RegistryIndex>[] = [];
const emptyIndex: RegistryIndex = { tools: new Map() };

function matchesDefinitions(index: RegistryIndex, entries: readonly ToolEntry[]): boolean {
  if (index.tools.size !== entries.length) return false;
  let position = 0;
  for (const entry of index.tools.values()) {
    if (entry !== entries[position++]) return false;
  }
  return true;
}

export class ToolRegistryImpl implements ToolRegistry {
  // Object.freeze(Map) 不能禁止 set/delete。两张表仅在类内可达，所有写路径先分离。
  #index = emptyIndex;
  #shared = true;

  /** @internal 只在全新 Runtime 装配时调用；外部工具与 actor 私有 schema 不走此入口。 */
  initializeBuiltIns(entries: readonly ToolEntry[]): void {
    if (this.#index !== emptyIndex || !entries.every((entry) => builtInContracts.has(entry))) {
      throw new Error("Expected a fresh registry and read-only built-in tools");
    }
    if (!entries.length) return;
    for (let i = 0; i < initialIndexes.length; i++) {
      const ref = initialIndexes[i]!;
      const index = ref.deref();
      if (!index || !matchesDefinitions(index, entries)) continue;
      this.#index = index;
      if (i > 0) {
        initialIndexes.splice(i, 1);
        initialIndexes.unshift(ref);
      }
      registryOwners.get(this)?.discardProjection();
      return;
    }
    // 冷路径继续由 register 处理顺序和别名冲突，不能另写一套准入规则。
    for (const entry of entries) this.register(entry);
    this.#shared = true;
    initialIndexes.unshift(new WeakRef(this.#index));
    if (initialIndexes.length > MAX_INITIAL_INDEXES) initialIndexes.pop();
  }

  #detach(): void {
    if (!this.#shared) return;
    const { tools, aliases } = this.#index;
    this.#index = {
      tools: tools.size ? new Map(tools) : new Map(),
      aliases: aliases && new Map(aliases),
    };
    this.#shared = false;
  }

  #removeAliasesFor(name: string): void {
    const { aliases } = this.#index;
    if (!aliases) return;
    for (const [alias, target] of aliases) {
      if (target === name) aliases.delete(alias);
    }
    if (!aliases.size) this.#index.aliases = undefined;
  }

  register(input: ToolEntry, options?: ToolRegistryRegisterOptions): void {
    const definition = builtInContracts.get(input);
    const entry = definition?.canonical ?? input;
    const name = entry.metadata.name;
    const previous = this.#index.tools.get(name);
    if (previous === entry && definition) {
      // 分支刷新只是重放只读声明。只有真的要补回别名时才分离，不让空操作复制整份目录。
      if (entry.aliases?.some((alias) => !this.has(alias))) {
        this.#detach();
        this.#registerAliases(name, entry.aliases, options);
      }
      return;
    }
    const owner = registryOwners.get(this);
    if (owner && !definition) {
      // 先核对再拆旧别名；同一 Runtime 内即便原地改写并重登，也要丢弃旧投影。
      assertExternalOwner(entry, owner.id);
      externalOwners.set(entry, owner.id);
    }
    this.#detach();
    if (previous) {
      if (!options?.silentDuplicateWarning) {
        console.warn(`Tool ${name} already registered, overwriting`);
      }
      this.#removeAliasesFor(name);
    }
    const displacedAliasTarget = this.#index.aliases?.get(name);
    if (displacedAliasTarget !== undefined) {
      // canonical 始终优先，别名不能遮蔽后来注册的同名工具。
      this.#index.aliases?.delete(name);
      if (!this.#index.aliases?.size) this.#index.aliases = undefined;
      if (!options?.silentDuplicateWarning) {
        console.warn(`Tool ${name} replaces alias previously targeting ${displacedAliasTarget}`);
      }
    }
    this.#index.tools.set(name, entry);
    if (entry.aliases) this.#registerAliases(name, entry.aliases, options);
    owner?.discardProjection();
  }

  #registerAliases(
    name: string,
    aliases: readonly string[],
    options?: ToolRegistryRegisterOptions,
  ): void {
    const index = this.#index;
    for (const alias of aliases) {
      const existingAliasTarget = index.aliases?.get(alias);
      if (
        alias === name ||
        index.tools.has(alias) ||
        (existingAliasTarget !== undefined && existingAliasTarget !== name)
      ) {
        // 兼容 alias 若静默覆盖 canonical/另一个 alias，会把一次工具调用路由到
        // 错误权限和 handler。冲突时拒绝本 alias，保留已注册身份。
        if (!options?.silentDuplicateWarning) {
          console.warn(`Tool alias ${alias} conflicts with an existing tool or alias; skipping`);
        }
        continue;
      }
      index.aliases ??= new Map();
      index.aliases.set(alias, name);
    }
  }

  unregister(name: string): void {
    if (this.#index.aliases?.has(name)) {
      this.#detach();
      this.#index.aliases?.delete(name);
      if (!this.#index.aliases?.size) this.#index.aliases = undefined;
      return;
    }
    if (!this.#index.tools.has(name)) return;
    this.#detach();
    this.#index.tools.delete(name);
    this.#removeAliasesFor(name);
    registryOwners.get(this)?.discardProjection();
  }

  #lookup(name: string): ToolEntry | undefined {
    const { tools, aliases } = this.#index;
    return tools.get(aliases?.get(name) ?? name);
  }

  get(name: string): ToolEntry | undefined {
    const entry = this.#lookup(name);
    return entry && registryOwners.has(this) ? runtimeToolView(entry) : entry;
  }

  has(name: string): boolean {
    return this.#index.tools.has(name) || this.#index.aliases?.has(name) === true;
  }

  list(): string[] {
    return Array.from(this.#index.tools.keys());
  }

  getMetadata(name: string): ToolMetadata | undefined {
    // 每次调用前都会枚举可见工具名；这里只读原声明元数据，不为整份目录构造校验器视图。
    return this.#lookup(name)?.metadata;
  }

  toContracts(): ModelToolContract[] {
    const contracts: ModelToolContract[] = [];
    for (const entry of this.#index.tools.values()) {
      if (entry.metadata.providerVisible === false) continue;
      const definition = builtInContracts.get(entry);
      if (definition?.contract) {
        contracts.push(definition.contract);
        continue;
      }
      const contract: ModelToolContract = {
        name: entry.metadata.name,
        description: toolDescriptionForProvider(entry.metadata),
        capability: entry.capability,
        executionMode: entry.executionMode,
        providerNative: entry.providerNative,
        // Wave 0.1：provider 看到的每个工具都带 `intent`，这里统一补字段，内置工具与 MCP 代理
        // 走同一条路径，不逐个改工具的 zod/JSON schema。是否必填只看工具契约的显式声明
        // （`metadata.requiresIntent`），执行期的校验读同一个字段，两边不会漂移。
        inputSchema: projectToolIntentSchema(entry.inputSchema, {
          required: entry.metadata.requiresIntent === true,
          strict: entry.strict,
        }),
        outputSchema: entry.outputSchema,
        ...(entry.strict === undefined ? {} : { strict: entry.strict }),
        readOnly: entry.metadata.readOnly,
        destructive: entry.metadata.destructive,
        concurrentSafe: entry.metadata.concurrentSafe,
        requiresUserInteraction:
          entry.requiresUserInteraction ?? entry.metadata.requiresUserInteraction,
        maxOutputBytes: entry.metadata.maxOutputBytes,
        timeoutMs: entry.metadata.timeoutMs,
        needsApproval: entry.metadata.needsApproval,
        sideEffectScope: entry.metadata.sideEffectScope,
        permission: entry.permission,
        resultBudget: entry.resultBudget,
        execute: undefined,
      };
      if (definition) definition.contract = freezeDeclaration(contract);
      contracts.push(contract);
    }
    return contracts;
  }
}

function toolDescriptionForProvider(metadata: ToolMetadata): string | undefined {
  const description = metadata.description;
  const instructions = metadata.modelInstructions?.map((line) => line.trim()).filter(Boolean) ?? [];
  if (instructions.length === 0) return description;

  const usage = ["Usage:", ...instructions.map((instruction) => `- ${instruction}`)].join("\n");
  return description && description.length > 0 ? `${description}\n\n${usage}` : usage;
}

// -----------------------------------------------
// Factory
// -----------------------------------------------

export function createToolRegistry(): ToolRegistry {
  return new ToolRegistryImpl();
}
