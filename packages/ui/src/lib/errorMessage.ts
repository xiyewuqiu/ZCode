/** 原样提取消息，供诊断和需要保留原文的调用方使用。 */
export function getRawErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = error.message;
    if (typeof message === "string") return message;
  }
  return String(error);
}

export function getErrorMessage(error: unknown): string {
  const rawMessage = getRawErrorMessage(error);

  // 远程连接链路里有的错误已经带了 "Error: ..." 前缀，
  // 上层再包装成 Error 或直接 String(error) 展示时，会叠成 "Error: Error: ..."。
  // 这里统一剥掉重复前缀，只保留真正有意义的错误内容。
  return rawMessage.replace(/^(Error:\s*)+/i, "").trim();
}
