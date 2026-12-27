import { memo, useMemo } from "react";
import type { ZCodeSessionEndedSubagent } from "@zcode/shared";
import type { RunningSubagentSummary, SubagentProjectionState } from "@zcode/shared/zcode-protocol-v4";
import { SubagentTeamProgress, useParentSubagents } from "@/app-shell/SubagentSessionSidePane.js";
import { WorkflowAgentFace } from "@/components/workflow-timeline/WorkflowAgentFace.js";
import { useToolPresentationCapabilities } from "@/ToolCallBlocks/presentationCapabilities.js";
import { SUBAGENT_WORKFLOW_COLOR } from "@/lib/subagentColors.js";
import { Button } from "@/components/ui/button.js";
import { useSessionSubagents } from "@/hooks/useSessionSubagents.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type {
  OpenScopedSubagentSideTabRequest,
  SubagentDirectorySidePaneTab,
} from "@/lib/workspaceSidePane.js";
import { formatTaskRelativeTime } from "@/lib/taskListItemPresentation.js";
import type { PaneWorkspaceScope } from "@/v4/paneLayoutStore.js";
import { V4PaneConversationProvider, useV4Conversation } from "@/v4/V4ConversationContext.js";

type DirectoryItem =
  | RunningSubagentSummary
  | NonNullable<SubagentProjectionState["ended"]>[number]
  | ZCodeSessionEndedSubagent;

const EMPTY_RUNNING: readonly RunningSubagentSummary[] = [];

export function buildSubagentDirectoryOpenRequest(
  tab: SubagentDirectorySidePaneTab,
  item: DirectoryItem,
): OpenScopedSubagentSideTabRequest {
  return {
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    rootSessionId: tab.rootSessionId,
    parentSessionId: tab.parentSessionId,
    childSessionId: item.childSessionId,
    subagentType: item.subagentType,
    title: item.title,
  };
}

const DirectoryRow = memo(function DirectoryRow({
  item,
  parentSessionId,
  onOpen,
}: {
  item: DirectoryItem;
  parentSessionId: string;
  onOpen: (item: DirectoryItem) => void;
}) {
  const { intl } = useZCodeIntl();
  const timestamp = "endedAt" in item ? item.endedAt : item.startedAt;
  const presentation = useToolPresentationCapabilities();
  const configuredColor = presentation.agentColor?.(item.subagentType);
  // parked 是 running 项的可选字段（不是 status 值）：显示等待表情和「等待后台任务」。
  const status = item.status === "running" && item.parked ? "parked" : item.status;
  const faceStatus =
    status === "success"
      ? "done"
      : status === "running"
        ? "running"
        : status === "failed"
          ? "failed"
          : undefined;
  return (
    <button
      type="button"
      data-testid="subagent-directory-row"
      data-child-session-id={item.childSessionId}
      data-subagent-status={status}
      className="flex w-full min-w-0 items-start gap-3 rounded-lg px-3 py-2 text-left text-ui-base transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
      onClick={() => onOpen(item)}
    >
      {/* 按首行行高居中，避免固定顶部偏移导致头像随字号变化错位。 */}
      <span className="flex h-[1lh] w-5 shrink-0 items-center justify-center">
        <WorkflowAgentFace
          avatarIndex={undefined}
          name={item.subagentType}
          status={faceStatus}
          idle={item.status === "cancelled" || item.status === "lost"}
          showCompletionMark={item.status === "success"}
          color={configuredColor ? SUBAGENT_WORKFLOW_COLOR[configuredColor] : undefined}
          className="size-5"
        />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-foreground">{item.title}</span>
          <span className={status === "success" ? "sr-only" : "shrink-0 text-ui-sm text-foreground-subtle"}>
            {intl.formatMessage({ id: `subagentDirectory.status.${status}` })}
          </span>
        </span>
        {"team" in item ? <SubagentTeamProgress item={item} parentSessionId={parentSessionId} /> : null}
        {item.summary ? (
          <span className="mt-0.5 block truncate text-ui-sm text-foreground-subtle">
            {item.summary}
          </span>
        ) : null}
      </span>
      {timestamp ? (
        <span className="shrink-0 text-ui-sm text-foreground-subtle">
          {formatTaskRelativeTime(timestamp, intl)}
        </span>
      ) : null}
    </button>
  );
});

export const SubagentDirectorySidePane = memo(function SubagentDirectorySidePane({
  tab,
  onOpenSubagentSession,
}: {
  tab: SubagentDirectorySidePaneTab;
  onOpenSubagentSession: (request: OpenScopedSubagentSideTabRequest) => void;
}) {
  const scope = useMemo<PaneWorkspaceScope>(
    () => ({
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    }),
    [tab.remoteSessionId, tab.workspaceIdentity, tab.workspacePath],
  );
  return (
    <V4PaneConversationProvider scope={scope}>
      <SubagentDirectoryContents tab={tab} onOpenSubagentSession={onOpenSubagentSession} />
    </V4PaneConversationProvider>
  );
});

const SubagentDirectoryContents = memo(function SubagentDirectoryContents({
  tab,
  onOpenSubagentSession,
}: {
  tab: SubagentDirectorySidePaneTab;
  onOpenSubagentSession: (request: OpenScopedSubagentSideTabRequest) => void;
}) {
  const { remoteSessionId } = useV4Conversation();
  const connectionId = remoteSessionId ?? tab.remoteSessionId;
  // 分页请求没有执行代；作用域变化时连同旧游标一起卸载，避免向新会话交付旧页。
  return (
    <SubagentDirectoryList
      key={JSON.stringify([
        tab.workspaceIdentity?.trim() || tab.workspacePath,
        connectionId,
        tab.rootSessionId,
        tab.parentSessionId,
      ])}
      tab={connectionId ? { ...tab, remoteSessionId: connectionId } : tab}
      onOpenSubagentSession={onOpenSubagentSession}
    />
  );
});

function SubagentDirectoryList({
  tab,
  onOpenSubagentSession,
}: {
  tab: SubagentDirectorySidePaneTab;
  onOpenSubagentSession: (request: OpenScopedSubagentSideTabRequest) => void;
}) {
  const { intl } = useZCodeIntl();
  const subagents = useParentSubagents(tab.parentSessionId);
  const directory = useSessionSubagents({
    enabled: Boolean(subagents),
    workspacePath: tab.workspacePath,
    workspaceIdentity: tab.workspaceIdentity,
    remoteSessionId: tab.remoteSessionId,
    sessionId: tab.parentSessionId,
    refreshKey: subagents?.revision ?? 0,
  });
  const running = subagents?.running ?? EMPTY_RUNNING;
  const endedTotal = subagents?.endedTotal ?? 0;
  const ended = useMemo(() => {
    if (!subagents || !subagents.endedTotal) return [];
    // 分页可能落后于续接或回退。只用它定位当前分支的已结束 child，不能给旧结果补新执行的 team。
    const eligible = new Set(subagents.childSessionIds);
    for (const row of subagents.running) eligible.delete(row.childSessionId);
    const previews = new Map(subagents.ended?.map((row) => [row.childSessionId, row]));
    return directory.ended.items.flatMap((item): DirectoryItem[] => {
      if (!eligible.has(item.childSessionId)) return [];
      const preview = previews.get(item.childSessionId);
      // lost 只有严格分页能证明；旧端和摘要窗口外的成员仍用原详情，不推断成功或团队身份。
      return [item.status !== "lost" && preview?.team ? preview : item];
    });
  }, [directory.ended.items, subagents]);
  const handleOpen = (item: DirectoryItem) => {
    onOpenSubagentSession(buildSubagentDirectoryOpenRequest(tab, item));
  };

  return (
    <div className="flex size-full min-h-0 flex-col bg-background">
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-3">
        {running.length > 0 ? (
          <section>
            <h3 className="px-3 pb-1.5 text-ui-sm font-medium text-foreground-subtlest">
              {intl.formatMessage({ id: "subagentDirectory.running" })} · {running.length}
            </h3>
            {running.map((item) => (
              <DirectoryRow
                key={item.childSessionId}
                item={item}
                parentSessionId={tab.parentSessionId}
                onOpen={handleOpen}
              />
            ))}
          </section>
        ) : null}

        <section className={running.length > 0 ? "mt-3" : undefined}>
          <h3 className="px-3 pb-1.5 text-ui-sm font-medium text-foreground-subtlest">
            {intl.formatMessage({ id: "subagentDirectory.ended" })} · {endedTotal}
          </h3>
          {ended.map((item) => (
            <DirectoryRow
              key={item.childSessionId}
              item={item}
              parentSessionId={tab.parentSessionId}
              onOpen={handleOpen}
            />
          ))}
          {endedTotal > 0 && directory.ended.nextCursor ? (
            <div className="px-3 pt-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={directory.loading}
                onClick={() => void directory.loadMore()}
              >
                {intl.formatMessage({ id: "subagentDirectory.showMore" })}
              </Button>
            </div>
          ) : null}
        </section>

        {directory.error ? (
          <p role="alert" className="mx-3 mt-4 text-ui-sm text-[var(--color-danger)]">
            {intl.formatMessage({ id: "subagentDirectory.loadFailed" })}
          </p>
        ) : null}
      </div>
    </div>
  );
}
