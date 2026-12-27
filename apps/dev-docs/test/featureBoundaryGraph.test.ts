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

  it("解析当前 feature boundary YAML 并保留未声明端点", async () => {
    const source = await readFile(
      resolve(
        process.cwd(),
        "../../.agents/skills/feature-boundary-planner/references/zcode-feature-graph.yaml",
      ),
      "utf8",
    );
    const graph = normalizeFeatureBoundaryGraph(parseYaml(source));
    const stats = getFeatureBoundaryGraphStats(graph);

    expect(stats).toMatchObject({
      nodeCount: 440,
      edgeCount: 857,
      unresolvedEndpointCount: 2,
    });
    expect(graph.nodes.filter((node) => node.kind === "unresolved").map((node) => node.id)).toEqual(
      ["capability.mcp-oauth-authorization", "persistence.desktop-user-data-root"],
    );
    expect(graph.nodes.map((node) => node.id)).toEqual(
      expect.arrayContaining([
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
      graph.nodes.find((node) => node.id === "service.cli-terminal-attachment")?.codeSeeds,
    ).toEqual(
      expect.arrayContaining([
        "connectTerminal · apps/zcode-cli/packages/cli/src/terminal-attachment/client.ts",
        "runAttachedTerminal · apps/zcode-cli/packages/cli/src/terminal-attachment/controller.ts",
      ]),
    );
    expect(
      graph.nodes.find((node) => node.id === "service.cli-plan-command")?.codeSeeds,
    ).toContain("runPlanCommand · apps/zcode-cli/packages/cli/src/plan-command.ts");
    expect(
      graph.nodes.find((node) => node.id === "state.workflow-plan-store")?.codeSeeds,
    ).toContain("createFilePlanStore · apps/zcode-cli/packages/cli/src/workflow-plan/store.ts");
    expect(
      graph.nodes.find((node) => node.id === "state.tool-concurrency-coordinator")?.codeSeeds,
    ).toContain("ToolConcurrencyCoordinator · apps/zcode-cli/packages/core/src/tool/executor/concurrency.ts");
    expect(
      graph.nodes.find((node) => node.id === "capability.cold-resume-reconciliation")?.codeSeeds,
    ).toContain("reconcileColdInputs · apps/zcode-cli/packages/core/src/runtime/methods/resume-recovery.ts");
    expect(
      graph.nodes.find((node) => node.id === "service.web-remote-attachment")?.codeSeeds,
    ).toContain("bindWebAttachment · packages/web/src/platform/webAttachment.ts");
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
