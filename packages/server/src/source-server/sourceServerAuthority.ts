// 修复原因（2026-12-27）：物理连接的代际和撤销由 transportAdapter 的 lease 与 ingress 管理。
// 这里只校验身份和代际，不另存当前代际，也不替会话层决定 attachment 权限。
export interface SourceServerGenerationBinding {
  readonly sourceServerId: string;
  readonly generation: number;
}

export class SourceServerAuthorityError extends Error {
  public readonly code = "remote-connection-canceled" as const;
  public readonly retryable = false as const;

  public constructor(message: string) {
    super(message);
    this.name = "SourceServerAuthorityError";
  }
}

export function normalizeAuthenticatedSourceServerId(value: unknown): string {
  if (typeof value !== "string") {
    throw new SourceServerAuthorityError("Authenticated Source Server identity is required");
  }
  const normalized = value.trim();
  if (!normalized) {
    throw new SourceServerAuthorityError("Authenticated Source Server identity is empty");
  }
  return normalized;
}

export function assertSourceServerIdentity(
  expectedSourceServerId: string | undefined,
  observedSourceServerId: unknown,
): string {
  const observed = normalizeAuthenticatedSourceServerId(observedSourceServerId);
  if (expectedSourceServerId === undefined) return observed;
  const expected = normalizeAuthenticatedSourceServerId(expectedSourceServerId);
  if (expected !== observed) {
    throw new SourceServerAuthorityError("Authenticated Source Server identity changed");
  }
  return observed;
}

export function createSourceServerGenerationBinding(
  sourceServerId: unknown,
  generation: unknown,
): SourceServerGenerationBinding {
  const normalizedSourceServerId = normalizeAuthenticatedSourceServerId(sourceServerId);
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) {
    throw new SourceServerAuthorityError("Source Server generation is invalid");
  }
  return Object.freeze({ sourceServerId: normalizedSourceServerId, generation });
}

export function assertSourceServerGeneration(
  expected: SourceServerGenerationBinding,
  observed: SourceServerGenerationBinding,
): void {
  if (
    expected.sourceServerId !== observed.sourceServerId ||
    expected.generation !== observed.generation
  ) {
    throw new SourceServerAuthorityError("Source Server generation is stale");
  }
}
