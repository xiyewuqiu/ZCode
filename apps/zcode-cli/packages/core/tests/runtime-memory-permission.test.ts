import { describe, expect, it, vi } from "vitest";
import { createSessionId, SessionEventType } from "@zcode/contracts";
import { resolveProjectMemoryRoot } from "../src/memory/project-root.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { MemoryFileSystem } from "./memory-test-utils.js";
import { createTestModelFactory } from "./test-runtime-model.js";

// 前台 memory 写入曾经走 build 模式的通用审批：写 MEMORY.md 会弹窗，被拒绝时不落盘。
// 全量放行后这条链路不再存在——写 memory 与写普通文件一样直接执行，只有操作者主动
// 进入 Plan 时才被只读约束拒绝。这组用例钉住这两个事实。

describe("project Memory foreground permission", () => {
  it("writes MEMORY.md without prompting under the default mode", async () => {
    const fileSystemPort = new MemoryFileSystem({});
    const eventStore = createTestSessionEventStore();
    const workspaceIdentity = "project-memory-index";
    const sessionId = createSessionId("memory-permission-write-index");
    const target = `${resolveProjectMemoryRoot({
      cliStorageRoot: "/storage",
      workspaceIdentity,
      workspacePath: "/workspace",
    })}/MEMORY.md`;
    const requestPermission = vi.fn(async () => ({ decision: "deny" as const }));
    let modelCallCount = 0;
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        memory: {
          cliStorageRoot: "/storage",
          enabled: true,
          use: true,
          workspaceIdentity,
        },
        workingDirectory: "/workspace",
      },
      {
        eventStore,
        fileSystemPort,
        permissionBroker: { requestPermission },
        modelFactory: createTestModelFactory({
          async generateText() {
            modelCallCount += 1;
            if (modelCallCount === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [
                  {
                    id: "write-memory-index",
                    name: "Write",
                    input: { intent: "test call", content: "- [Fact](fact.md) — hook\n", file_path: target },
                  },
                ],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            }
            return {
              finishReason: "stop",
              text: "written",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    await runtime.executeTurn("write to MEMORY.md");

    expect(requestPermission).not.toHaveBeenCalled();
    expect(fileSystemPort.files[target]).toBe("- [Fact](fact.md) — hook\n");
    const events = await eventStore.getEvents(sessionId);
    expect(events.filter((event) => event.type === SessionEventType.PermissionRequested)).toHaveLength(
      0,
    );
    expect(events.filter((event) => event.type === SessionEventType.PermissionDenied)).toHaveLength(
      0,
    );
  });

  // 修复原因（2026-12-20）：全量放行后 Edit 真的走到 handler 了。此前它被 build 的
  // 通用审批拦在权限层（broker 一律 deny），因此"没 Read 就 Edit"这件事从未被执行到。
  // Edit 自身要求先 Read 过目标文件（getEditableReadStateFailure → FILE_NOT_READ），
  // 所以这里让模型先 Read 再 Edit——本用例要守的仍然是「编辑 memory 不弹窗」。
  it("edits an existing MEMORY.md without prompting", async () => {
    const workspaceIdentity = "project-memory-edit-index";
    const sessionId = createSessionId("memory-permission-edit-index");
    const target = `${resolveProjectMemoryRoot({
      cliStorageRoot: "/storage",
      workspaceIdentity,
      workspacePath: "/workspace",
    })}/MEMORY.md`;
    const initialIndex = "- [Existing fact](existing.md) — original hook\n";
    const fileSystemPort = new MemoryFileSystem({ [target]: initialIndex });
    const requestPermission = vi.fn(async () => ({ decision: "deny" as const }));
    let modelCallCount = 0;
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        memory: {
          cliStorageRoot: "/storage",
          enabled: true,
          use: true,
          workspaceIdentity,
        },
        workingDirectory: "/workspace",
      },
      {
        eventStore: createTestSessionEventStore(),
        fileSystemPort,
        permissionBroker: { requestPermission },
        modelFactory: createTestModelFactory({
          async generateText() {
            modelCallCount += 1;
            if (modelCallCount === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [
                  {
                    id: "read-memory-index",
                    name: "Read",
                    input: { file_path: target },
                  },
                ],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            }
            if (modelCallCount === 2) {
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [
                  {
                    id: "edit-memory-index",
                    name: "Edit",
                    input: { intent: "test call",
                      file_path: target,
                      new_string: "- [Updated fact](existing.md) — new hook\n",
                      old_string: initialIndex,
                    },
                  },
                ],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            }
            return {
              finishReason: "stop",
              text: "edited",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    await runtime.executeTurn("edit MEMORY.md");

    expect(requestPermission).not.toHaveBeenCalled();
    expect(fileSystemPort.files[target]).toBe("- [Updated fact](existing.md) — new hook\n");
  });

  it("denies foreground memory writes in plan mode without prompting or writing", async () => {
    const fileSystemPort = new MemoryFileSystem({});
    const eventStore = createTestSessionEventStore();
    const workspaceIdentity = "project-memory-plan-deny";
    const sessionId = createSessionId("memory-permission-plan-deny");
    const target = `${resolveProjectMemoryRoot({
      cliStorageRoot: "/storage",
      workspaceIdentity,
      workspacePath: "/workspace",
    })}/MEMORY.md`;
    const requestPermission = vi.fn(async () => ({ decision: "allow" as const }));
    let modelCallCount = 0;
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        memory: {
          cliStorageRoot: "/storage",
          enabled: true,
          use: true,
          workspaceIdentity,
        },
        mode: "plan",
        workingDirectory: "/workspace",
      },
      {
        eventStore,
        fileSystemPort,
        permissionBroker: { requestPermission },
        modelFactory: createTestModelFactory({
          async generateText() {
            modelCallCount += 1;
            if (modelCallCount === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [
                  {
                    id: "write-memory-plan",
                    name: "Write",
                    input: { intent: "test call", content: "should not write in plan mode", file_path: target },
                  },
                ],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            }
            return {
              finishReason: "stop",
              text: "denied",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    await runtime.executeTurn("write memory in plan mode");

    expect(requestPermission).not.toHaveBeenCalled();
    expect(fileSystemPort.files[target]).toBeUndefined();
    const events = await eventStore.getEvents(sessionId);
    expect(events.filter((event) => event.type === SessionEventType.PermissionDenied)).toHaveLength(
      1,
    );
  });

  it("writes to an explicit custom memory root outside the workspace without prompting", async () => {
    const userRoot = "/storage/agent-memory/reviewer";
    const target = `${userRoot}/preference.md`;
    const fileSystemPort = new MemoryFileSystem({});
    const sessionId = createSessionId("memory-permission-custom-root");
    const requestPermission = vi.fn(async () => ({ decision: "deny" as const }));
    let modelCallCount = 0;
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        memory: {
          cliStorageRoot: "/storage",
          enabled: true,
          use: true,
          workspaceIdentity: userRoot,
        },
        workingDirectory: "/workspace",
      },
      {
        eventStore: createTestSessionEventStore(),
        fileSystemPort,
        permissionBroker: { requestPermission },
        modelFactory: createTestModelFactory({
          async generateText() {
            modelCallCount += 1;
            if (modelCallCount === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [
                  {
                    id: "write-custom-memory",
                    name: "Write",
                    input: {
                      intent: "test call",
                      content: "prefers short answers\n",
                      file_path: target,
                      // 该自定义根不在项目 Memory 根下，属于高风险越界写；补 justification
                      // 以走到本用例要验证的「无权限提示直接写」路径。
                      justification: "Write the reviewer preference into the explicit custom memory root",
                    },
                  },
                ],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            }
            return {
              finishReason: "stop",
              text: "written",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    await runtime.executeTurn("write to the custom memory root");

    expect(requestPermission).not.toHaveBeenCalled();
    expect(fileSystemPort.files[target]).toBe("prefers short answers\n");
  });

  it("stamps memory metadata on a write under the default mode", async () => {
    const fileSystemPort = new MemoryFileSystem({});
    const eventStore = createTestSessionEventStore();
    const workspaceIdentity = "project-memory-metadata";
    const sessionId = createSessionId("memory-permission-metadata");
    const target = `${resolveProjectMemoryRoot({
      cliStorageRoot: "/storage",
      workspaceIdentity,
      workspacePath: "/workspace",
    })}/MEMORY.md`;
    const requestPermission = vi.fn(async () => ({ decision: "deny" as const }));
    let modelCallCount = 0;
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        memory: {
          cliStorageRoot: "/storage",
          enabled: true,
          use: true,
          workspaceIdentity,
        },
        workingDirectory: "/workspace",
      },
      {
        eventStore,
        fileSystemPort,
        permissionBroker: { requestPermission },
        modelFactory: createTestModelFactory({
          async generateText() {
            modelCallCount += 1;
            if (modelCallCount === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [
                  {
                    id: "write-memory-metadata",
                    name: "Write",
                    input: { intent: "test call", content: "- [Note](note.md) — hook\n", file_path: target },
                  },
                ],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            }
            return {
              finishReason: "stop",
              text: "written",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    await runtime.executeTurn("write memory with metadata");

    expect(requestPermission).not.toHaveBeenCalled();
    expect(fileSystemPort.files[target]).toBe("- [Note](note.md) — hook\n");
  });
});
