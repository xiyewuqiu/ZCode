import type { Node } from "web-tree-sitter";
import {
  MAX_IMPORTS_PER_FILE,
  SymbolCollector,
  declarationSignature,
  endLineOf,
  findLeadingDocStartLine,
  startLineOf,
  type ExtractResult,
} from "./shared.js";

/**
 * Bash 符号提取。
 *
 * 节点形状（tree-sitter-bash，实测）：
 * - `foo() { }` 与 `function foo() { }` 都是 `function_definition name: (word)`；
 * - `source ./x.sh` / `. ./x.sh` 是 `command name: (command_name (word))`；
 * - 顶层赋值是 `variable_assignment name:` 或 `declaration_command` 内的赋值。
 *
 * 脚本没有导出语义：非下划线开头视为 exported，够用且不丢符号。
 */

const IMPORT_COMMANDS = new Set(["source", "."]);
const ASSIGNMENT_TYPES = new Set(["variable_assignment"]);

export function extractBash(root: Node, source: string): ExtractResult {
  const collector = new SymbolCollector();
  const imports: string[] = [];
  const seenImports = new Set<string>();

  const addImport = (value: string): void => {
    const specifier = value.trim().replace(/^["']|["']$/g, "");
    if (!specifier || seenImports.has(specifier) || imports.length >= MAX_IMPORTS_PER_FILE) {
      return;
    }
    seenImports.add(specifier);
    imports.push(specifier);
  };

  const readCommandName = (node: Node): string => {
    const name = node.childForFieldName("name");
    return name?.text.trim() ?? "";
  };

  const handleCommand = (node: Node): void => {
    const command = readCommandName(node);
    if (!IMPORT_COMMANDS.has(command)) return;
    for (const arg of node.namedChildren) {
      if (arg?.type === "word") {
        addImport(arg.text);
        return;
      }
      if (arg?.type === "string") {
        addImport(arg.text);
        return;
      }
    }
  };

  const handleFunction = (node: Node): void => {
    const name = node.childForFieldName("name")?.text.trim();
    if (!name) return;
    const docStartLine = findLeadingDocStartLine(node);
    collector.add({
      name,
      kind: "function",
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      ...(docStartLine ? { docStartLine } : {}),
      signature: declarationSignature(source, node),
      exported: !name.startsWith("_"),
    });
  };

  const handleAssignment = (node: Node): void => {
    const nameNode = node.childForFieldName("name");
    const name = nameNode?.text.trim();
    if (!name) return;
    collector.add({
      name,
      kind: "variable",
      startLine: startLineOf(node),
      endLine: endLineOf(node),
      signature: declarationSignature(source, node),
      exported: !name.startsWith("_"),
    });
  };

  const visit = (node: Node): void => {
    switch (node.type) {
      case "function_definition":
        handleFunction(node);
        return;
      case "command":
        handleCommand(node);
        return;
      case "declaration_command":
        for (const child of node.namedChildren) {
          if (child && ASSIGNMENT_TYPES.has(child.type)) handleAssignment(child);
        }
        return;
      default:
        if (ASSIGNMENT_TYPES.has(node.type)) handleAssignment(node);
        return;
    }
  };

  for (const child of root.namedChildren) {
    if (child) visit(child);
  }

  return { symbols: collector.symbols, imports, references: [] };
}
