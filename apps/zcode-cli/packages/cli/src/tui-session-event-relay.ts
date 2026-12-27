// TUI 常驻会话事件中继。
//
// 单独成模块是为了让「换 app 时重挂」这条性质可被直接单测：若埋在 tui-prompt-handler
// 的闭包里，只能靠一整套 app 工厂假件才能验，而漏挂的后果很安静——换 session 后 TUI 再也
// 收不到出回合事件（dwf 进度、通知驱动回合），界面看起来完全正常。
import type { SessionEvent } from "@zcode/contracts";

/** 从 runtime 上读出订阅函数；读不到就返回 undefined（能力不在静态类型面上）。 */
type SessionEventSubscriberReader = (
  runtime: unknown,
) => ((sink: { onSessionEvent: (event: SessionEvent) => void }) => () => void) | undefined;

interface TuiSessionEventRelay {
  /** 注册一个 sink；返回退订。首个 sink 会触发实挂。 */
  addSink: (sink: (event: SessionEvent) => void) => () => void;
  /** 换 app 后重挂：先断旧的，再挂到当前 runtime 上。无 sink 时不挂。 */
  reattach: () => void;
  /** 拆掉当前订阅（不清空 sink 注册表）。 */
  detach: () => void;
  /** 当前是否挂着（测试与诊断用）。 */
  isAttached: () => boolean;
}

export function createTuiSessionEventRelay(input: {
  /** 每次重挂时读当前 app 的 runtime——闭包读取而不是传值，才能跟上 replaceApp。 */
  currentRuntime: () => unknown;
  readSubscriber: SessionEventSubscriberReader;
}): TuiSessionEventRelay {
  const sinks = new Set<(event: SessionEvent) => void>();
  let detachCurrent: (() => void) | undefined;
  let generation = 0;

  const detach = (): void => {
    // 退订前先撤权；runtime 可能已把回调放进微任务，甚至在退订时同步发最后一帧。
    generation += 1;
    const release = detachCurrent;
    detachCurrent = undefined;
    release?.();
  };

  const reattach = (): void => {
    detach();
    if (sinks.size === 0) return;
    const owner = generation;
    const subscribe = input.readSubscriber(input.currentRuntime());
    const release = subscribe?.({
      onSessionEvent: (event) => {
        for (const sink of sinks) {
          if (generation !== owner) break;
          sink(event);
        }
      },
    });
    // subscribe 也能同步推送并触发切换，迟到的旧句柄只能归还，不能覆盖新订阅。
    if (generation === owner) detachCurrent = release;
    else release?.();
  };

  return {
    addSink: (sink) => {
      sinks.add(sink);
      if (sinks.size === 1) reattach();
      return () => {
        sinks.delete(sink);
        if (sinks.size === 0) detach();
      };
    },
    reattach,
    detach,
    isAttached: () => detachCurrent !== undefined,
  };
}
