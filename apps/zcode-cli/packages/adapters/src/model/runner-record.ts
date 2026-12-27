export function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  // 数组也是 object，但不是 provider metadata / usage / chunk record；把它当记录会让
  // 运行时校验在错误边界上读到数组的命名属性，随后把非法响应伪装成空的合法响应。
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function stringProperty(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function numberProperty(
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function nonNegativeSafeIntegerProperty(
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = numberProperty(record, key);
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function stringMetadata(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
