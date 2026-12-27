import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ZCODE_AGENT_PROVIDER } from "@zcode/shared";
import type { CreateTaskRequest } from "@/app-shell/types.js";
import { isCurrentWorkspaceResolution, useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";
import { loadPluginCreatorPrefill } from "@/settings/pluginCreatorPrefill.js";
import { isWorkspaceReadOnly } from "@/store/tabStore.js";
import { useTabStore, useTabStoreApi } from "@/store/TabStoreProvider.js";
import { usePaneLayoutStore } from "@/v4/paneLayoutStore.js";
import { resolveWorkbenchNewTaskTarget } from "@/conversation-workspace-target/workbenchTarget.js";
import { useWorkbenchGroupStore } from "@/v4/workbenchGroupStore.js";

function selectActiveWorkspaceTab(state: ReturnType<ReturnType<typeof useTabStoreApi>["getState"]>) {
  const tab = state.tabs.find((candidate) => candidate.id === state.activeTabId);
  return tab?.kind === "workspace" ? tab : undefined;
}

export function usePluginCreator(
  onCreateTask: ((request?: CreateTaskRequest) => void) | undefined,
) {
  const { intl } = useZCodeIntl();
  const tabStore = useTabStoreApi();
  const activeWorkspacePath = useTabStore((state) => state.activeWorkspacePath);
  const activeWorkspaceIdentity = useTabStore((state) => state.activeWorkspaceIdentity);
  const activeWorkspaceTab = useTabStore(selectActiveWorkspaceTab);
  const paneLayout = usePaneLayoutStore((state) => state);
  const group = useWorkbenchGroupStore((state) =>
    state.activeGroupId ? (state.groups[state.activeGroupId] ?? null) : null,
  );
  const target = resolveWorkbenchNewTaskTarget({
    activeWorkspacePath,
    activeWorkspaceIdentity,
    activeWorkspaceTab,
    activeGroup: group,
    paneLayout,
  });
  const resolution = useWorkspaceServicesResolution(
    target?.workspacePath,
    target?.remoteSessionId,
    target?.workspaceIdentity,
    target?.remoteTarget,
    {
      sourceServerId: target?.sourceServerId,
      remoteHistoryId: target?.remoteHistoryId,
      worktreeCwd: target?.worktreeCwd,
      cwd: target?.cwd,
    },
  );
  // resolution 由浅比较 selector 保持稳定；不能用每次 render 新建的 target 对象重置在途操作。
  const scope = useMemo(
    () => ({ active: true, workspacePath: target?.workspacePath, resolution, onCreateTask }),
    [target?.workspacePath, resolution, onCreateTask],
  );
  useEffect(() => {
    scope.active = true;
    return () => {
      scope.active = false;
    };
  }, [scope]);
  const pending = useRef<object | null>(null);
  const [busyScope, setBusyScope] = useState<object | null>(null);
  const create = useCallback(async () => {
    const { workspacePath, resolution: route, onCreateTask: submit } = scope;
    if (pending.current === scope || !workspacePath?.trim() || !submit) return;
    const targetKey = route.workspaceKey;
    if (!route.rpcReady || !route.cwd || !targetKey) {
      toast(intl.formatMessage({ id: "pluginCreator.unavailable" }), { variant: "warning" });
      return;
    }
    const targetWorkspace = { workspacePath, workspaceIdentity: route.workspaceIdentity };
    const isCurrent = () => {
      const state = tabStore.getState();
      const groups = useWorkbenchGroupStore.getState();
      const current = resolveWorkbenchNewTaskTarget({
        activeWorkspacePath: state.activeWorkspacePath,
        activeWorkspaceIdentity: state.activeWorkspaceIdentity,
        activeWorkspaceTab: selectActiveWorkspaceTab(state),
        activeGroup: groups.activeGroupId ? (groups.groups[groups.activeGroupId] ?? null) : null,
        paneLayout: usePaneLayoutStore.getState(),
      });
      return Boolean(
        scope.active && current && current.workspacePath === workspacePath &&
        isCurrentWorkspaceResolution(current, route) &&
        !isWorkspaceReadOnly(state, workspacePath, route.workspaceIdentity),
      );
    };
    // 读取技能与准备草稿都可能跨过同项目切工作树或重连，提交前必须重新核对实际目录和代理。
    if (!isCurrent()) return;
    pending.current = scope;
    setBusyScope(scope);
    try {
      const cwd = route.cwd;
      const prefill = await loadPluginCreatorPrefill(
        () =>
          route.services.skillsService.list({
            workspacePath: cwd,
            workspaceIdentity: route.workspaceIdentity,
            provider: ZCODE_AGENT_PROVIDER,
          }),
        isCurrent,
      );
      if (prefill && isCurrent()) {
        logger.info("[PluginCreator] 已解析创建技能", { workspaceKey: targetKey });
        submit({ ...prefill, targetWorkspace, expectedWorkspaceKey: targetKey, isCurrent });
      }
    } catch (error) {
      if (isCurrent()) {
        logger.warn("[PluginCreator] 创建技能不可用", {
          error: error instanceof Error ? error.message : String(error),
          workspaceKey: targetKey,
        });
        toast(intl.formatMessage({ id: "pluginCreator.unavailable" }), { variant: "warning" });
      }
    } finally {
      if (pending.current === scope) pending.current = null;
      if (scope.active) setBusyScope(null);
    }
  }, [intl, scope, tabStore]);
  return { create, busy: busyScope === scope, available: Boolean(target && onCreateTask) };
}
