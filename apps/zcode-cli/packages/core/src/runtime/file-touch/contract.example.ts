/**
 * cli-file-touch 标准调用示例：先改的会话在别人改了同一条区间后收到一条窄告警。
 */
import { createSessionId, createTurnId } from "@zcode/contracts";
import type { FileTouchIndex } from "./contract.types.js";
import { FileTouchIndex as RuntimeFileTouchIndex } from "./runtime.js";

export async function exampleWarnEarlierSession(): Promise<string[]> {
  const index: FileTouchIndex = new RuntimeFileTouchIndex({ coalesceMs: 0 });
  const earlier = createSessionId("sess_earlier");
  const later = createSessionId("sess_later");
  const delivered: string[] = [];

  index.registerSession({
    sessionId: earlier,
    steer: async (input) => {
      delivered.push(input);
      return {
        kind: "queued",
        pendingInputId: "pending_1",
        queueLength: 1,
        turnId: createTurnId("turn_1"),
      };
    },
  });
  index.registerSession({
    sessionId: later,
    steer: async () => ({ kind: "rejected", reason: "no_active_turn" }),
  });

  index.noteTouches({
    mutations: [{ path: "src/a.ts", ranges: [{ end: 20, start: 10 }], toolName: "Edit" }],
    sessionId: earlier,
  });
  index.noteTouches({
    mutations: [
      { intent: "rename the retry helper", path: "src/a.ts", ranges: [{ end: 25, start: 15 }], toolName: "Edit" },
    ],
    sessionId: later,
  });
  await index.flush();
  index.dispose();
  // delivered[0] 里是 <file-conflict-notice>：路径、overlap="15-20"、工具与 intent，没有 diff。
  return delivered;
}
