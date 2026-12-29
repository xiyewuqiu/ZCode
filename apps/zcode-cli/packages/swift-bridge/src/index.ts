/**
 * Swift bridge placeholder.
 * To be implemented when Swift integration is needed.
 */

export const isSwiftAvailable = (): boolean => {
  if (process.platform !== "darwin") {
    return false;
  }
  // 占位实现：尚未接入 Swift 探测，macOS 上同样固定返回不可用。
  return false;
};

export const detectSwiftVersion = async (): Promise<string | null> => {
  if (!isSwiftAvailable()) {
    return null;
  }
  // 占位实现：isSwiftAvailable 恢复真实探测后再解析 `swift --version`。
  return null;
};
