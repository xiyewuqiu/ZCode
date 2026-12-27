import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  getFeatureBoundaryGraphStats,
  getFeatureBoundaryNeighborhood,
  type FeatureBoundaryGraph,
} from "@/data/featureBoundaryGraph.js";
import { normalizeFeatureBoundaryGraph } from "@/data/featureBoundaryGraphSource.js";

const fixture: FeatureBoundaryGraph = {
  schemaVersion: 1,
  graphId: "fixture",
  purpose: "test",
  nodes: [
    {
      id: "capability.alpha",
      kind: "capability",
      label: "Alpha",
      aliases: [],
      docs: [],
      codeSeeds: [],
      invariants: [],
    },
    {
      id: "service.beta",
      kind: "service",
      label: "Beta",
      aliases: [],
      docs: [],
      codeSeeds: [],
      invariants: [],
    },
    {
      id: "state.gamma",
      kind: "state-owner",
      label: "Gamma",
      aliases: [],
      docs: [],
      codeSeeds: [],
      invariants: [],
    },
  ],
  edges: [
    {
      from: "capability.alpha",
      to: "service.beta",
      type: "served-by",
      rank: "must-inspect",
    },
    {
      from: "state.gamma",
      to: "capability.alpha",
      type: "projects-to",
      rank: "should-inspect",
    },
  ],
};

describe("feature boundary graph helpers", () => {
  it("保留节点、边和按类型统计", () => {
    expect(getFeatureBoundaryGraphStats(fixture)).toEqual({
      nodeCount: 3,
      edgeCount: 2,
      unresolvedEndpointCount: 0,
      kindCounts: {
        capability: 1,
        service: 1,
        "state-owner": 1,
      },
    });
  });

  it("返回选中节点的一阶邻居，并补出未声明端点", () => {
    const graph: FeatureBoundaryGraph = {
      ...fixture,
      edges: [
        ...fixture.edges,
        {
          from: "capability.alpha",
          to: "missing.delta",
          type: "depends-on",
          rank: "conditional",
        },
      ],
    };

    const neighborhood = getFeatureBoundaryNeighborhood(graph, "capability.alpha");
    expect(neighborhood.nodes.map((node) => node.id)).toEqual([
      "capability.alpha",
      "service.beta",
      "state.gamma",
      "missing.delta",
    ]);
    expect(neighborhood.edges).toHaveLength(3);
    expect(neighborhood.edges[2]).toMatchObject({
      source: "capability.alpha",
      target: "missing.delta",
    });
  });

  it("当前 feature boundary YAML 显式声明全部端点并隔离 Web 与桌面端口", async () => {
    const source = await readFile(
      resolve(
        process.cwd(),
        "../../.agents/skills/feature-boundary-planner/references/zcode-feature-graph.yaml",
      ),
      "utf8",
    );
    const graph = normalizeFeatureBoundaryGraph(parseYaml(source));
    const stats = getFeatureBoundaryGraphStats(graph);

    // 规范化会补出 unresolved 占位节点，不能只靠总数判断生产图谱完整。
    expect(stats).toMatchObject({
      nodeCount: 444,
      edgeCount: 867,
      unresolvedEndpointCount: 0,
    });
    expect(new Set(graph.nodes.map((node) => node.id)).size).toBe(stats.nodeCount);
    expect(graph.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from: "boundary.web-remote-replayable",
          to: "service.web-remote-attachment",
          type: "attaches-through",
        }),
        expect.objectContaining({
          from: "service.zcode-agent-connection-scope",
          to: "state.source-session-write-ownership",
          type: "checks-writes-against",
        }),
      ]),
    );
    expect(graph.edges.some((edge) =>
      edge.to === "service.shared-host-attachment" &&
      (edge.from === "boundary.web-remote-replayable" || edge.from === "capability.remote-delivery") &&
      edge.rank !== "invariant-only",
    )).toBe(false);
    expect(graph.nodes.map((node) => node.id)).toEqual(
      expect.arrayContaining([
        "capability.mcp-oauth-authorization",
        "persistence.desktop-user-data-root",
        "service.local-runtime-composition",
        "state.source-session-write-ownership",
        "state.cli-file-touch",
        "surface.context-index-overview",
        "capability.central-session-execution",
        "state.session-execution-authority",
        "persistence.session-journal",
        "service.session-execution-publisher",
        "service.cli-terminal-attachment",
        "capability.dynamic-workflow-plan",
        "state.workflow-plan-store",
        "persistence.workflow-plan-files",
        "service.cli-plan-command",
        "capability.cli-tool-concurrency",
        "state.tool-concurrency-coordinator",
        "capability.cold-resume-reconciliation",
        "service.cold-resume-recovery",
        "service.web-remote-attachment",
        "capability.sea-cli-runtime-packaging",
        "service.sea-keyring-runtime",
        "capability.prompt-enhancer-channel",
        "service.prompt-enhancer-channel",
        "evidence.execution-centralization-regression",
      ]),
    );
    expect(
      graph.nodes.find((node) => node.id === "service.desktop-local-host-startup")?.codeSeeds,
    ).toEqual(
      expect.arrayContaining([
        "packages/desktop/src/main/localExecutionProcess.ts",
        "packages/desktop/src/host/localExecutionSurface.ts",
        "createSessionResidentOwnerBridge · packages/desktop/src/host/session-resident/owner-bridge.ts",
      ]),
    );
    expect(
      graph.nodes.find((node) => node.id === "state.tool-concurrency-coordinator")?.codeSeeds,
    ).toContain(
      "ToolConcurrencyCoordinator · apps/zcode-cli/packages/core/src/tool/executor/concurrency/coordinator.ts",
    );
    expect(
      graph.nodes.find((node) => node.id === "service.cold-resume-recovery")?.codeSeeds,
    ).toEqual(
      expect.arrayContaining([
        "stageRecoveryCheckpoint · apps/zcode-cli/packages/adapters/src/storage/session-store/recovery-checkpoint.ts",
        "projectRecoveryCheckpoint · apps/zcode-cli/packages/core/src/runtime/methods/resume-recovery-checkpoint.ts",
      ]),
    );
    expect(
      graph.nodes.find((node) => node.id === "state.source-session-write-ownership")?.codeSeeds,
    ).toContain("packages/services/src/zcode-agent/sessionWriteAdmission.ts");
    expect(
      graph.nodes.find((node) => node.id === "service.cli-terminal-attachment")?.codeSeeds,
    ).toEqual(
      expect.arrayContaining([
        "connectTerminal · apps/zcode-cli/packages/cli/src/terminal-attachment/client.ts",
        "runAttachedTerminal · apps/zcode-cli/packages/cli/src/terminal-attachment/controller.ts",
      ]),
    );
    expect(
      graph.nodes.find((node) => node.id === "service.cli-plan-command")?.codeSeeds,
    ).toContain("runPlanCommand · apps/zcode-cli/packages/cli/src/workflow-plan/command.ts");
    expect(
      graph.nodes.find((node) => node.id === "state.workflow-plan-store")?.codeSeeds,
    ).toContain("createFilePlanStore · apps/zcode-cli/packages/cli/src/workflow-plan/store.ts");
    expect(
      graph.nodes.find((node) => node.id === "state.session-execution-authority")?.codeSeeds,
    ).toEqual(
      expect.arrayContaining([
        "captureSessionExecutionTarget · apps/zcode-cli/packages/bootstrap/src/session-execution/execution-target.ts",
        "observeSessionTurnStart · apps/zcode-cli/packages/bootstrap/src/session-execution/execution-state.ts",
      ]),
    );
    expect(
      graph.nodes.find((node) => node.id === "capability.cold-resume-reconciliation")?.codeSeeds,
    ).toContain("reconcileColdInputs · apps/zcode-cli/packages/core/src/runtime/methods/resume-recovery.ts");
    expect(
      graph.nodes.find((node) => node.id === "service.web-remote-attachment")?.codeSeeds,
    ).toEqual(
      expect.arrayContaining([
        "resolveSessionLink · packages/web/src/main.tsx",
        "AttachedSession · packages/web/src/main.tsx",
        "bindWebAttachment · packages/web/src/platform/webAttachment.ts",
      ]),
    );
    expect(
      graph.nodes.find((node) => node.id === "service.sea-keyring-runtime")?.codeSeeds,
    ).toContain("prepareSeaKeyring · apps/zcode-cli/packages/cli/src/sea-keyring-runtime.ts");
    expect(
      graph.nodes.find((node) => node.id === "service.prompt-enhancer-channel")?.codeSeeds,
    ).toContain("createPromptEnhancerChannel · packages/services/src/prompt-enhancer/promptEnhancerChannel.ts");
    expect(
      graph.nodes.find((node) => node.id === "evidence.execution-centralization-regression")?.codeSeeds,
    ).toContain("apps/zcode-cli/packages/core/tests/tool-concurrency.test.ts");
    expect(
      graph.edges.some(
        (edge) =>
          edge.from === "service.cli-terminal-attachment" &&
          edge.to === "capability.central-session-execution" &&
          edge.type === "submits-commands-through",
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (edge) =>
          edge.from === "capability.dynamic-workflow-plan" &&
          edge.to === "state.workflow-plan-store" &&
          edge.type === "owned-by",
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (edge) =>
          edge.from === "capability.cli-tool-concurrency" &&
          edge.to === "state.tool-concurrency-coordinator" &&
          edge.type === "owned-by",
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (edge) =>
          edge.from === "capability.cold-resume-reconciliation" &&
          edge.to === "capability.central-session-execution" &&
          edge.type === "must-not-redeliver-through",
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (edge) =>
          edge.from === "service.web-remote-attachment" &&
          edge.to === "boundary.web-remote-replayable" &&
          edge.type === "enforces",
      ),
    ).toBe(true);
  });
});
