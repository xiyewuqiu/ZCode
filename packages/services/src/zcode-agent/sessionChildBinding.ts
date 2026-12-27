import type { ZCodeAgentWorkspaceTarget } from "./zcodeAgent.js";
import type { ZCodeProtocolClient } from "./zcodeProtocolClient.js";

export type SessionChildBindingKind = "fork" | "selection_side_chat";

export interface PendingSessionChildBindingInput {
  client: ZCodeProtocolClient;
  target: ZCodeAgentWorkspaceTarget;
  bindingId: string;
  parentSessionId: string;
  commandId: string;
  kind: SessionChildBindingKind;
  bind: (childSessionId: string) => Promise<void>;
  /** 已完成的 flight 也必须复核原 child 路由，不能把同 ID 重建当作旧绑定。 */
  isCurrent?: () => boolean;
}

/**
 * 一次命令投递的 child 反向绑定关联表。
 *
 * 关联表按物理 client + nonce 索引，故不能被另一个 Worker 或同名 session 借用。
 * 绑定回调只允许接受一个 child；CLI 重复发同一个 child 时共享同一个 Promise，
 * 不会把 Main 的 binding admission 调两次。
 */
export interface PendingSessionChildBinding extends PendingSessionChildBindingInput {
  readonly childSessionId?: string;
  readonly bindPromise?: Promise<void>;
  readonly confirmed: boolean;
  bindChild(childSessionId: string): Promise<void>;
}

class PendingSessionChildBindingRecord implements PendingSessionChildBinding {
  readonly client: ZCodeProtocolClient;
  readonly target: ZCodeAgentWorkspaceTarget;
  readonly bindingId: string;
  readonly parentSessionId: string;
  readonly commandId: string;
  readonly kind: SessionChildBindingKind;
  private readonly admit: PendingSessionChildBindingInput["bind"];
  readonly isCurrent?: () => boolean;
  private revoked = false;
  private _childSessionId?: string;
  private _bindPromise?: Promise<void>;

  constructor(input: PendingSessionChildBindingInput) {
    this.client = input.client;
    this.target = input.target;
    this.bindingId = input.bindingId;
    this.parentSessionId = input.parentSessionId;
    this.commandId = input.commandId;
    this.kind = input.kind;
    this.admit = input.bind;
    this.isCurrent = input.isCurrent;
  }

  // Map.delete 不会撤销已取出的记录或已排入微任务的回调。撤销后旧引用不能响应成功。
  revoke(): void {
    this.revoked = true;
  }

  private assertActive(): void {
    if (this.revoked) throw new Error("fault.sessionChildBinding.childMismatch");
  }

  readonly bind = (id: string) => this.bindChild(id);

  get childSessionId(): string | undefined {
    return this._childSessionId;
  }

  get bindPromise(): Promise<void> | undefined {
    return this._bindPromise;
  }

  get confirmed(): boolean {
    return !this.revoked && this.bindingConfirmed && (this.isCurrent?.() ?? true);
  }

  private bindingConfirmed = false;

  bindChild(childSessionId: string): Promise<void> {
    this.assertActive();
    if (childSessionId === this.parentSessionId) throw new Error("fault.sessionChildBinding.childMismatch");
    if (this._childSessionId !== undefined && this._childSessionId !== childSessionId) {
      throw new Error("fault.sessionChildBinding.multipleChildren");
    }
    if (this._bindPromise) return this._bindPromise;

    this._childSessionId = childSessionId;
    // 先发布唯一 flight 再调用 Host；同步重入和同步抛错也不能二次申请。记录 ID 只代表
    // 收到请求，不代表已通过绑定，提前返回的 accepted 不能越过在途或失败的准入。
    this._bindPromise = Promise.resolve().then(async () => {
      this.assertActive();
      await this.admit(childSessionId);
      this.assertActive();
      this.bindingConfirmed = true;
    });
    return this._bindPromise;
  }
}

export class SessionChildBindingRegistry {
  private readonly pendingByClient = new WeakMap<
    ZCodeProtocolClient,
    Map<string, PendingSessionChildBindingRecord>
  >();

  register(input: PendingSessionChildBindingInput): PendingSessionChildBinding {
    let pending = this.pendingByClient.get(input.client);
    if (!pending) {
      pending = new Map();
      this.pendingByClient.set(input.client, pending);
    }
    if (pending.has(input.bindingId)) {
      throw new Error("fault.sessionChildBinding.duplicateInFlight");
    }
    const record = new PendingSessionChildBindingRecord(input);
    pending.set(input.bindingId, record);
    return record;
  }

  get(client: ZCodeProtocolClient, bindingId: string): PendingSessionChildBinding | undefined {
    return this.pendingByClient.get(client)?.get(bindingId);
  }

  remove(
    client: ZCodeProtocolClient,
    bindingId: string,
    expected?: PendingSessionChildBinding,
  ): void {
    const pending = this.pendingByClient.get(client);
    const record = pending?.get(bindingId);
    if (!pending || !record || (expected && record !== expected)) return;
    record.revoke();
    pending.delete(bindingId);
  }

  clearClient(client: ZCodeProtocolClient): void {
    for (const record of this.pendingByClient.get(client)?.values() ?? []) record.revoke();
    this.pendingByClient.delete(client);
  }
}
