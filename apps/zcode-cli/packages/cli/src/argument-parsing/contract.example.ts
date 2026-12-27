import type { CliArgumentsContract, TerminalAttachmentContract } from "./contract.js";

/** 先提取可变长度工具规则，再交给同一个严格全局解析器。 */
export function exampleCliArguments(contract: CliArgumentsContract) {
  const extracted = contract.extractDisallowedToolsArgs([
    "--disallowedTools",
    "WebFetch",
    "--toolsearch-mode",
    "local",
    "--prompt",
    "hello",
  ]);
  return {
    ...contract.parseGlobalArgs(extracted.args),
    toolDisallowlist: extracted.toolDisallowlist,
  };
}

/** Terminal adapter 只通过公开契约暴露连接、错误归一化和未知回执提示。 */
export function exampleTerminalAttachment(contract: TerminalAttachmentContract) {
  return {
    connect: contract.connectTerminal,
    failure: contract.terminalError(new Error("transport failure")),
    unknown: contract.unknownOutcome("command-id"),
  };
}
