import type {
  DynamicWorkflowRunArtifact,
  DynamicWorkflowRunArtifactBytes,
  DynamicWorkflowRunArtifactItemPage,
  DynamicWorkflowRunArtifactItemsResult,
  DynamicWorkflowRunWorkspaceNode,
  DynamicWorkflowRunWorkspaceNodeResult,
  DynamicWorkflowRunWorkspaceNodeResultQuery,
  DynamicWorkflowRunEventPage,
  DynamicWorkflowRunEventsResult,
  DynamicWorkflowRunPort,
} from "@zcode/contracts";
import { WORKFLOW_RUN_EVENTS_PAGE_LIMITS } from "@zcode/shared/zcode-protocol-v4";
import { toProtocolEvent } from "../dynamic-workflow-run-progress-payload.js";
import { readWorkflowArtifactBytes } from "../dynamic-workflow-run-artifact-read.js";
import { listArtifactItemsFrom } from "../dynamic-workflow-run-artifact-queries.js";
import {
  pageByCountOnly,
  supportsEventPages,
} from "../dynamic-workflow-run-journal.js";
import {
  listWorkspaceNodesFrom,
  readWorkspaceNodeResultFrom,
} from "../dynamic-workflow-run-workspace.js";
import { artifactsOf } from "../dynamic-workflow-run-observation.js";
import type { DynamicWorkflowRunServiceDeps } from "./dependencies.js";

/** 事件、产物和工作区只从 journal 读取，不接收启动或取消能力。 */
export function createJournalReads(
  deps: Pick<DynamicWorkflowRunServiceDeps, "journal" | "parentSessionId" | "artifactStore">,
): Required<Pick<
  DynamicWorkflowRunPort,
  | "listEvents"
  | "listArtifacts"
  | "listArtifactItems"
  | "readArtifact"
  | "listWorkspaceNodes"
  | "readWorkspaceNodeResult"
>> {
  return {
    async listEvents(
      runId: string,
      options: DynamicWorkflowRunEventPage,
    ): Promise<DynamicWorkflowRunEventsResult> {
      // 审计面要的是逐字节的事件（report 的 item 也在内，线上再经载荷界裁剪），但一页的条数与
      // 字节数都有界（docs/execution-engine.md「Reading the journal」）：调用方不给时取协议的
      // 两道上限。网关总是给全两者，这里的缺省只防别的调用方写出一次无界读。
      const page = {
        ...(options.afterSequence === undefined ? {} : { afterSequence: options.afterSequence }),
        limit: options.limit ?? WORKFLOW_RUN_EVENTS_PAGE_LIMITS.maxEvents,
        maxBytes: options.maxBytes ?? WORKFLOW_RUN_EVENTS_PAGE_LIMITS.maxBytes,
      };
      const { events, hasMore } = supportsEventPages(deps.journal)
        ? deps.journal.listEventPage(runId, page)
        : pageByCountOnly(deps.journal, runId, page);
      return {
        events: events.map((stored) => toProtocolEvent(stored.sequence, stored.event)),
        hasMore,
      };
    },

    /**
     * 本 run 的用户面产物清单。UI 冷恢复与中枢详情的
     * durable 读法：`workflowRuns.artifacts` 投影是 memory-only，重启后为空，而版本历史的
     * 持久家一直是 journal 的 `kind = "artifact"` 行。
     *
     * 归并规则整段复用 {@link artifactsOf}——终态快照（`getTask`）与本方法必须给出**同一份**
     * 清单，两处各归并一份迟早会在「失败行算不算一版」这种地方分叉。
     *
     * ⚠ 术语：这里的 artifact 是脚本发布给用户看的产出，不是端口上的 `output`（脚本顶层
     * 返回值，引擎内部也叫 artifact）。
     *
     * 未知 runId 与「本 journal 没有产物读面」都回 `undefined`：对调用方是同一个业务事实。
     */
    async listArtifacts(runId: string): Promise<readonly DynamicWorkflowRunArtifact[] | undefined> {
      return artifactsOf(runId, deps.journal).artifacts;
    },

    /**
     * 喂给某个预置产物的 `report` 条目，按 journal sequence 升序分页（看板的取数面）。
     * 越界 cursor 得到空页而不是错误——翻到尾巴是正常的翻页结局。
     */
    async listArtifactItems(
      runId: string,
      artifactId: string,
      page: DynamicWorkflowRunArtifactItemPage,
    ): Promise<DynamicWorkflowRunArtifactItemsResult> {
      return listArtifactItemsFrom(deps.journal, runId, artifactId, page);
    },

    /**
     * 读某个产物版本的字节。授权链（run 属于本会话 ∧ journal 有该版本的 completed 行 ⇒ 取
     * 行上的 uri）整段在 {@link readWorkflowArtifactBytes}，那里画了链路图。
     *
     * `parentSessionId` 用**本服务的**那一个（= 本 app 的会话），刻意不收参数：服务实例本就
     * 按父会话构造，让调用方传任意会话等于开一个跨会话读洞——与 `listRunsForSession` 同一条
     * 论证，只是那边是枚举、这边是字节。
     */
    async readArtifact(
      runId: string,
      artifactId: string,
      version: number,
    ): Promise<DynamicWorkflowRunArtifactBytes | undefined> {
      return readWorkflowArtifactBytes(
        {
          journal: deps.journal,
          parentSessionId: deps.parentSessionId,
          ...(deps.artifactStore === undefined ? {} : { artifactStore: deps.artifactStore }),
        },
        runId,
        artifactId,
        version,
      );
    },

    /**
     * 工作区 transcript 的清单与正文。授权链
     * 与 readArtifact 同一条（run 属于本会话），两条都走——清单上的 args 已经是路径与命令行。
     * 整段在 dynamic-workflow-run-workspace.ts。
     */
    async listWorkspaceNodes(
      runId: string,
    ): Promise<readonly DynamicWorkflowRunWorkspaceNode[] | undefined> {
      return listWorkspaceNodesFrom(
        { journal: deps.journal, parentSessionId: deps.parentSessionId },
        runId,
      );
    },

    async readWorkspaceNodeResult(
      runId: string,
      siteId: string,
      ordinal: number,
      query: DynamicWorkflowRunWorkspaceNodeResultQuery,
    ): Promise<DynamicWorkflowRunWorkspaceNodeResult | undefined> {
      return readWorkspaceNodeResultFrom(
        { journal: deps.journal, parentSessionId: deps.parentSessionId },
        runId,
        siteId,
        ordinal,
        query,
      );
    },
  };
}
