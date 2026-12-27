/** 沿用现有函数签名；这里只声明边界，不复制选项表或参数校验。 */
export type CliArgumentsContract = Pick<
  typeof import("../arguments.js"),
  "parseGlobalArgs" | "extractDisallowedToolsArgs" | "isProtocolServerInvocation"
>;

/**
 * Terminal attachment 只暴露稳定的 CLI adapter 入口；鉴权、能力协商和未知回执语义仍由实现负责。
 * 不把 Bootstrap/session-execution 的内部对象或方法引入 CLI adapter 契约。
 */
export type TerminalAttachmentContract = Pick<
  typeof import("../terminal-attachment/client.js"),
  "connectTerminal" | "terminalError" | "unknownOutcome"
>;
