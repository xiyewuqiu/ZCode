import { useEffect, useRef } from "react";
import type { IPlatformService } from "@zcode/shared";
import { matchesWorkspaceAttachment } from "@/lib/workspaceServiceResolver.js";
import { remoteWorkspaceTabKey as remoteWorkspaceKey } from "@/store/tabWorkspaceIdentity.js";
import { usePaneLayoutStore, type PaneWorkspaceScope } from "@/v4/paneLayoutStore.js";
import { useWorkbenchGroupStore } from "@/v4/workbenchGroupStore.js";
import { logger } from "@/logger.js";
import {
  bindRemoteWorkspacePath,
  getRemoteWorkspaceSession,
  useRemoteWorkspaceSessionStore,
  unregisterRemoteWorkspaceSession,
} from "@/store/remoteWorkspaceSessionStore.js";
import {
  isWorkspaceTab,
  type TabStore,
  type WindowTabState,
  type WorkspaceTabState,
} from "@/store/tabStore.js";

// 跨标签分屏和工作台组自带 scope，不能从当前活动 tab 推断最后一个观察者。
// 这里只读布局投影，不复制会话状态，也不以同路径认领另一台设备。
export function someRemotePane(references: (scope: PaneWorkspaceScope) => boolean): boolean {
  if (Object.values(usePaneLayoutStore.getState().panes).some((pane) => references(pane.workspaceScope))) {
    return true;
  }
  return Object.values(useWorkbenchGroupStore.getState().groups).some((group) =>
    references(group.primaryBinding.workspaceScope) ||
    Object.values(group.panes).some((pane) => references(pane.workspaceScope)),
  );
}

export function hasRemoteWorkspaceView(
  tabs: readonly WindowTabState[],
  workspaceKey?: string,
  sessionId?: string,
): boolean {
  const bindings = useRemoteWorkspaceSessionStore.getState().sessionIdByWorkspaceIdentity;
  const references = (scope: PaneWorkspaceScope) => {
    const identity = remoteWorkspaceKey(scope);
    const sessionMatches = sessionId && (scope.remoteSessionId === sessionId ||
      (identity && bindings[identity] === sessionId));
    return Boolean((workspaceKey && identity === workspaceKey) || sessionMatches);
  };
  return tabs.some((tab) => isWorkspaceTab(tab) && references(tab)) || someRemotePane(references);
}

export function collectClosedRemoteWorkspaceKeys(
  previousWorkspaceTabs: WorkspaceTabState[],
  nextWorkspaceTabs: WorkspaceTabState[],
): string[] {
  const nextRemoteWorkspaceKeys = new Set(
    nextWorkspaceTabs.flatMap((tab) => {
      const workspaceKey = remoteWorkspaceKey(tab);
      return workspaceKey ? [workspaceKey] : [];
    }),
  );
  const closedRemoteWorkspaceKeys = new Set<string>();

  for (const previousTab of previousWorkspaceTabs) {
    const workspaceKey = remoteWorkspaceKey(previousTab);
    const sameTab = nextWorkspaceTabs.find((tab) => tab.id === previousTab.id);
    const rekeyedTab = nextWorkspaceTabs.find(
      (tab) => tab.previousWorkspaceIdentity?.trim() === workspaceKey,
    );
    if (
      !workspaceKey ||
      nextRemoteWorkspaceKeys.has(workspaceKey) ||
      Boolean(sameTab) ||
      Boolean(rekeyedTab)
    ) {
      continue;
    }
    closedRemoteWorkspaceKeys.add(workspaceKey);
  }

  return [...closedRemoteWorkspaceKeys];
}

export function collectClosedRemoteWorkspaceSessionIds(
  previousWorkspaceTabs: WorkspaceTabState[],
  nextWorkspaceTabs: WorkspaceTabState[],
  rememberedSessionIdsByWorkspaceKey: ReadonlyMap<string, string>,
): string[] {
  const previousLiveSessionIds = new Set(
    previousWorkspaceTabs
      .map((tab) => tab.remoteSessionId)
      .filter((sessionId): sessionId is string => Boolean(sessionId)),
  );

  return collectClosedRemoteWorkspaceKeys(
    previousWorkspaceTabs,
    nextWorkspaceTabs,
  ).flatMap((workspaceKey) => {
    const sessionId = rememberedSessionIdsByWorkspaceKey.get(workspaceKey);
    // 同一 session 仍由其它项目视图引用时，不能从断连记忆补发 dispose。
    return sessionId && !previousLiveSessionIds.has(sessionId) &&
      !nextWorkspaceTabs.some((tab) => tab.remoteSessionId === sessionId)
      ? [sessionId]
      : [];
  });
}

export function useRemoteWorkspaceTabLifecycle({
  tabs,
  activeWorkspaceTab,
  platform,
  onRemoteWorkspaceTabsClosed,
  tabStoreApi,
}: {
  tabs: WindowTabState[];
  activeWorkspaceTab: WorkspaceTabState | null;
  platform: IPlatformService;
  onRemoteWorkspaceTabsClosed?: (workspaceKeys: string[]) => void;
  tabStoreApi: Pick<TabStore, "getState" | "subscribe">;
}) {
  const rememberedSessionIdsByWorkspaceKeyRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    const remembered = rememberedSessionIdsByWorkspaceKeyRef.current;
    const remember = (workspaceTabs: WorkspaceTabState[]) => {
      for (const tab of workspaceTabs) {
        const key = remoteWorkspaceKey(tab);
        if (key && tab.remoteSessionId) remembered.set(key, tab.remoteSessionId);
      }
    };
    remember(tabStoreApi.getState().tabs.filter(isWorkspaceTab));
    // 关闭意图和剩余视图必须来自同一次 store 变更；React 合并渲染可能跳过中间的换代或关闭。
    return tabStoreApi.subscribe((state, previous) => {
      if (state.tabs === previous.tabs) return;
      const event = state.lastClosedWorkspaceEvent;
      // 切换、重排和换代只更新记忆，不从快照差异推断用户移除。
      const nextWorkspaceTabs = state.tabs.filter(isWorkspaceTab);
      remember(nextWorkspaceTabs);
      if (!event || previous.lastClosedWorkspaceEvent === event) {
        const keys = new Set(nextWorkspaceTabs.map(remoteWorkspaceKey));
        for (const key of remembered.keys()) {
          if (!keys.has(key)) remembered.delete(key);
        }
        return;
      }
      const previousWorkspaceTabs = previous.tabs.filter(isWorkspaceTab);
      const closing = previousWorkspaceTabs.find((tab) => remoteWorkspaceKey(tab) === event.workspaceKey);
      const sessionId = closing?.remoteSessionId ?? collectClosedRemoteWorkspaceSessionIds(
        previousWorkspaceTabs,
        nextWorkspaceTabs,
        remembered,
      ).find((id) => id === remembered.get(event.workspaceKey));
      remembered.delete(event.workspaceKey);
      if (event.origin !== "user-close" || !closing ||
          hasRemoteWorkspaceView(tabStoreApi.getState().tabs, event.workspaceKey, sessionId)) return;
      const owner = useRemoteWorkspaceSessionStore.getState().sessionIdByWorkspaceIdentity[event.workspaceKey];
      if (owner && owner !== sessionId) return;
      const attachment = sessionId ? getRemoteWorkspaceSession(sessionId) : null;
      // 断连后仅凭记忆不能释放同 id 新登记的其它 scope。
      if (attachment?.workspaceIdentity && attachment.workspaceIdentity.trim() !== event.workspaceKey) return;
      onRemoteWorkspaceTabsClosed?.([event.workspaceKey]);
      if (!sessionId) return;
      void (async () => {
        try {
          await platform.disposeRemoteSession(sessionId);
        } catch (error) {
          logger.warn("[Root] 释放远程 session 失败:", { sessionId, error });
        } finally {
          if (attachment && getRemoteWorkspaceSession(sessionId) === attachment &&
              !hasRemoteWorkspaceView(tabStoreApi.getState().tabs, undefined, sessionId)) {
            unregisterRemoteWorkspaceSession(sessionId);
          }
        }
      })();
    });
  }, [onRemoteWorkspaceTabsClosed, platform, tabStoreApi]);

  useEffect(() => {
    if (!activeWorkspaceTab?.remoteSessionId || !tabs.includes(activeWorkspaceTab)) return;
    // 激活是展示意图，不是 bind ACK。旧标签晚挂载时只能刷新已核准的兼容路径索引，不能抢回身份。
    const { remoteSessionId, workspacePath } = activeWorkspaceTab;
    if (matchesWorkspaceAttachment(activeWorkspaceTab, remoteSessionId, useRemoteWorkspaceSessionStore.getState())) {
      bindRemoteWorkspacePath(workspacePath, remoteSessionId);
    }
  }, [activeWorkspaceTab, tabs]);
}
