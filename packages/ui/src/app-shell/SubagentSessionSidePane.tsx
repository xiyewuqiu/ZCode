import { memo, useEffect, useMemo } from "react";
import type { SubagentProjectionState } from "@zcode/shared/zcode-protocol-v4";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type {
  OpenScopedSubagentSideTabRequest,
  OpenBackgroundBashSideTabRequest,
  SubagentSessionSidePaneTab,
} from "@/lib/workspaceSidePane.js";
import type { PaneWorkspaceScope } from "@/v4/paneLayoutStore.js";
import { SessionPane, useSessionPaneLease } from "@/v4/SessionPane.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";
import { V4PaneConversationProvider, useV4Conversation } from "@/v4/V4ConversationContext.js";

/** 目录和详情都读直属父会话。换层或换父时，不能在 effect 交接前借用上一帧的成员。 */
export function useParentSubagents(parentSessionId: string) {
  const { layer } = useV4Conversation();
  const [lease, setLease] = useSessionPaneLease(parentSessionId, layer);
  useEffect(() => {
    const nextLease = layer.acquire(parentSessionId);
    setLease({ sessionId: parentSessionId, layer, lease: nextLease });
    return () => nextLease.release();
  }, [layer, parentSessionId, setLease]);
  const { snapshot } = useConversationProjection(lease);
  return snapshot?.sessionId === parentSessionId ? snapshot.subagents : undefined;
}

type ProjectedMember =
  | SubagentProjectionState["running"][number]
  | NonNullable<SubagentProjectionState["ended"]>[number];

export function SubagentTeamProgress({
  item,
  parentSessionId,
  detail = false,
}: {
  item: ProjectedMember;
  parentSessionId: string;
  detail?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const { team } = item;
  if (!team || team.coordinatorSessionId !== parentSessionId) return null;
  const status = item.status === "running" && item.parked ? "parked" : item.status;
  return (
    <span
      data-testid={detail ? "subagent-session-progress" : "subagent-directory-progress"}
      data-child-session-id={item.childSessionId}
      data-subagent-status={status}
      data-team-task-id={team.taskId}
      data-team-source={team.source}
      className={detail
        ? "shrink-0 border-b border-border px-3 py-2 text-ui-sm text-foreground-subtle [overflow-wrap:anywhere]"
        : "mt-0.5 block text-ui-sm text-foreground-subtle [overflow-wrap:anywhere]"}
    >
      {detail ? `${intl.formatMessage({ id: `subagentDirectory.status.${status}` })} · ` : null}
      {intl.formatMessage(
        { id: team.source === "history" ? "chat.subagent.teamHistory" : "chat.subagent.teamOwnership" },
        { taskId: team.taskId, count: team.ownedTaskCount },
      )}
    </span>
  );
}

function SubagentSessionProgress({ tab }: { tab: SubagentSessionSidePaneTab }) {
  const subagents = useParentSubagents(tab.parentSessionId);
  // 续接仍复用 childSessionId；必须先选当前行，再看 team，不能回退到旧结束行的归属。
  const item = subagents?.running.find((row) => row.childSessionId === tab.childSessionId)
    ?? subagents?.ended?.find((row) => row.childSessionId === tab.childSessionId);
  return item ? <SubagentTeamProgress item={item} parentSessionId={tab.parentSessionId} detail /> : null;
}

export const SubagentSessionSidePane = memo(function SubagentSessionSidePane({
  tab,
  isDesktop,
  focused,
  compactForRemoteControl = false,
  onOpenBrowserUrl,
  onOpenCodeViewer,
  onOpenFileLink,
  onOpenSubagentSession,
  onOpenBackgroundBash,
}: {
  tab: SubagentSessionSidePaneTab;
  isDesktop?: boolean;
  focused: boolean;
  compactForRemoteControl?: boolean;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
  onOpenBackgroundBash?: (request: OpenBackgroundBashSideTabRequest) => void;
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
      <div className="flex size-full min-h-0 min-w-0 flex-col">
        <SubagentSessionProgress tab={tab} />
        <div className="min-h-0 flex-1">
          <SessionPane
            paneId={tab.id}
            isDesktop={isDesktop}
            sessionId={tab.childSessionId}
            rootSessionId={tab.rootSessionId}
            readOnly
            allowWorkspaceFileRewind
            compactForRemoteControl={compactForRemoteControl}
            focused={focused}
            workspacePath={tab.workspacePath}
            workspaceIdentity={tab.workspaceIdentity}
            remoteSessionId={tab.remoteSessionId}
            onOpenBrowserUrl={onOpenBrowserUrl}
            onOpenCodeViewer={onOpenCodeViewer}
            onOpenFileLink={onOpenFileLink}
            onOpenSubagentSession={onOpenSubagentSession}
            onOpenBackgroundBash={onOpenBackgroundBash}
          />
        </div>
      </div>
    </V4PaneConversationProvider>
  );
});
