import { AsyncLocalStorage } from "node:async_hooks";
import type { ZCodeAgentSessionTarget } from "./zcodeAgent.js";

export type SessionCreationAdmission = <R>(
  target: ZCodeAgentSessionTarget,
  run: () => Promise<R>,
) => Promise<R>;

type ChildAdmission = (childSessionId: string) => Promise<void>;

interface SessionAdmission {
  create?: SessionCreationAdmission;
  child?: ChildAdmission;
}

// ALS.run 返回后异步后代仍持有原 store。已消费/已结束与真正的内部无上下文调用必须可区分，
// 否则同一授权的第二次创建会被误当作无须准入的内部直调。
interface AdmissionScope {
  pending?: SessionAdmission;
  closed: boolean;
}
const admission = new AsyncLocalStorage<AdmissionScope>();

export function takeSessionAdmission(): SessionAdmission {
  const current = admission.getStore();
  if (!current) return {};
  const captured = current.pending;
  if (!captured) throw new Error("fault.connection.closed");
  delete current.pending;
  return captured;
}

/** Worker 启动、长寿命监听及反向 RPC 不继承调用方的一次性凭据。 */
export function consumeSessionAdmission<T>(run: (grant: SessionAdmission) => T): T {
  return admission.exit(run, takeSessionAdmission());
}

async function withAdmission<T>(grant: SessionAdmission, run: () => Promise<T>): Promise<T> {
  const scope: AdmissionScope = { closed: false };
  const assertOpen = () => {
    if (scope.closed) throw new Error("fault.connection.closed");
  };
  const { create, child } = grant;
  let reserved = false;
  scope.pending = create ? {
    create: async (target, execute) => {
      assertOpen();
      if (reserved) throw new Error("fault.command.sessionMismatch");
      reserved = true;
      // Host 可能异步取得租约；回调退出后保存的投递函数也必须立即失效。
      let available = true;
      try {
        return await create(target, async () => {
          assertOpen();
          if (!available) throw new Error("fault.command.sessionMismatch");
          available = false;
          return execute();
        });
      } finally {
        available = false;
      }
    },
  } : {
    child: async (id) => {
      assertOpen();
      await child!(id);
      assertOpen();
    },
  };
  try {
    return await admission.run(scope, run);
  } finally {
    scope.closed = true;
    delete scope.pending;
  }
}

export function withSessionChildBinding<T>(bind: ChildAdmission, run: () => Promise<T>): Promise<T> {
  return withAdmission({ child: bind }, run);
}

export function withSessionCreationAdmission<T>(
  admit: SessionCreationAdmission,
  run: () => Promise<T>,
): Promise<T> {
  return withAdmission({ create: admit }, run);
}
