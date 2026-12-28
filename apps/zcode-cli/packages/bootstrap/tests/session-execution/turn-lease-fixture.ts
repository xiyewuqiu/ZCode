import { vi } from "vitest";
import { startPromptTurn } from "../../src/zcode-protocol-v4/commands/prompt-turn.js";
import type {
  V4CommandCoreHost,
  V4SessionRecordView,
} from "../../src/zcode-protocol-v4/commands/types.js";

export function fixture() {
  const sendInput = vi.fn();
  const runtime = {
    getActiveForegroundExecutionId: vi.fn<() => string | undefined>(),
    getActiveTurnInfo: vi.fn<() => { turnId: string } | undefined>(),
  };
  const record = {
    app: { sessionId: "session", runtime, sendInput },
    persistence: "immediate",
    workspace: { workspacePath: "/workspace" },
  } as unknown as V4SessionRecordView;
  const host = {
    getRecord: vi.fn<V4CommandCoreHost["getRecord"]>(() => record),
    afterLegacyStateMutation: vi.fn<NonNullable<V4CommandCoreHost["afterLegacyStateMutation"]>>(
      async () => {},
    ),
    drainSessionExecution: vi.fn<NonNullable<V4CommandCoreHost["drainSessionExecution"]>>(
      async () => {},
    ),
    logger: { warn: vi.fn() },
  } satisfies V4CommandCoreHost;
  function start(turnId: string, automationId?: string) {
    const done = Promise.withResolvers<void>();
    runtime.getActiveForegroundExecutionId.mockReturnValue(`execution-${turnId}`);
    sendInput.mockResolvedValueOnce({ kind: "started_turn", turnId, completion: done.promise });
    return {
      done,
      receipt: startPromptTurn(host, record, { inputId: "reused", content: "input", automationId }),
    };
  }
  return { host, record, runtime, sendInput, start };
}
