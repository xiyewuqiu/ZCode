export const SOURCE_SERVER_ATTACHMENT_MODES = [
  "desktop-continuous",
  "web-remote-replayable",
] as const;

export type SourceServerAttachmentMode = (typeof SOURCE_SERVER_ATTACHMENT_MODES)[number];

export interface SourceServerGenerationBinding {
  readonly sourceServerId: string;
  readonly generation: number;
}

export interface SourceServerAttachmentBinding extends SourceServerGenerationBinding {
  readonly attachmentId: string;
  readonly mode: SourceServerAttachmentMode;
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

export function assertSourceServerAttachment(
  expected: SourceServerGenerationBinding,
  attachment: SourceServerAttachmentBinding,
): void {
  if (typeof attachment.attachmentId !== "string" || !attachment.attachmentId.trim()) {
    throw new SourceServerAuthorityError("Source Server attachment identity is empty");
  }
  if (!SOURCE_SERVER_ATTACHMENT_MODES.includes(attachment.mode)) {
    throw new SourceServerAuthorityError("Source Server attachment mode is invalid");
  }
  assertSourceServerGeneration(expected, attachment);
}

/**
 * 只管理一个物理 Source generation 的可撤销 binding；不持有 session、task、ACK 或 UI 状态。
 */
export class SourceServerGenerationGuard {
  #current: SourceServerGenerationBinding | undefined;
  #controller = new AbortController();
  #revoked = false;

  public get signal(): AbortSignal {
    return this.#controller.signal;
  }

  public current(): SourceServerGenerationBinding | undefined {
    return this.#current;
  }

  public commit(binding: SourceServerGenerationBinding): SourceServerGenerationBinding {
    const normalized = createSourceServerGenerationBinding(
      binding.sourceServerId,
      binding.generation,
    );
    if (this.#revoked) throw new SourceServerAuthorityError("Source Server generation is revoked");
    if (this.#current) {
      if (normalized.sourceServerId !== this.#current.sourceServerId) {
        throw new SourceServerAuthorityError("Source Server identity does not match current owner");
      }
      if (normalized.generation <= this.#current.generation) {
        throw new SourceServerAuthorityError("Source Server generation is not newer");
      }
    }
    this.#current = normalized;
    return normalized;
  }

  public assertCurrent(binding: SourceServerGenerationBinding): void {
    if (this.#revoked || this.#controller.signal.aborted || !this.#current) {
      throw new SourceServerAuthorityError("Source Server generation is unavailable");
    }
    assertSourceServerGeneration(this.#current, binding);
  }

  public revoke(reason = new SourceServerAuthorityError("Source Server generation was revoked")): void {
    if (this.#revoked) return;
    this.#revoked = true;
    this.#current = undefined;
    this.#controller.abort(reason);
  }
}
