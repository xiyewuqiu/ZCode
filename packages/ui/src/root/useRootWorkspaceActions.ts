import { stageV4ComposerDraftAttachments } from "@/v4/composer/composerDraftWorkspaceTransfer.js";
import { readProjectSidebarView } from "@/project-sidebar/index.js";
import {
  captureProjectMembership,
  prepareNavigationTarget,
  useProjectWorkspaceNavigation,
} from "@/project-sidebar/useProjectWorkspaceNavigation.js";
import { getWorkspaceKey } from "@/lib/workspaceKey.js";
/* eslint-disable max-lines -- Root workspace action hook 集中编排项目、远程和 conversation 入口；合并期保持动作边界完整，后续按领域拆分。 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  remoteHostIdFromWorkspaceIdentity,
  type IPlatformService,
  type ZCodeTaskClientMode,
} from "@zcode/shared";
import type { IServiceAccessor } from "@zcode/services";
import type {
  CreateTaskOptions,
  CreateTaskRequest,
  RemoteConnectionOpenPreference,
} from "@/app-shell/types.js";
import { isRendererReloadNavigation } from "@/lib/rendererNavigation.js";
import { parseWslUncWorkspacePath } from "@/lib/wslUncWorkspace.js";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";
import { formatRemoteWorkspaceActionError } from "@/lib/remoteConnectionPresentation.js";
import { ensureTaskNavigationWorkspace } from "@/app-shell/taskNavigationWorkspace.js";
import { useComposerClientNamespace } from "@/hooks/useServices.js";
import {
  resolveComposerScope,
  ensurePendingTaskDraft,
  bindPendingTaskDraft,
  rememberComposerWorkspaceScope,
  readComposerWorkspaceScope,
} from "@/v4/composer/composerDraftStore.js";
import { openFolderFromWorkspaceEntry } from "@/root/openWorkspaceFolderEntry.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useConversationWorkspaceActions } from "@/root/useConversationWorkspaceActions.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { notifyTaskNavigationCommitted } from "@/store/zcodeSessionStoreNavigation.js";
import { type TabStore, type TabStoreState } from "@/store/tabStore.js";
import type { RootProps } from "@/root/types.js";
import {
  hadPersistedPaneLayoutAtModuleLoad,
  INITIAL_PANE_LAYOUT,
  usePaneLayoutStore,
} from "@/v4/paneLayoutStore.js";
import { resolveWorkbenchNewTaskTarget } from "@/conversation-workspace-target/workbenchTarget.js";
import type { WorkbenchNewTaskTarget } from "@/conversation-workspace-target/workbenchTarget.js";
import { useWorkbenchGroupStore } from "@/v4/workbenchGroupStore.js";
import {
  persistV4ComposerDraft,
  readV4ComposerDraft,
  V4_DRAFT_SCOPE_ROOT,
} from "@/v4/composer/composerDraftStore.js";

/** 新任务落点：identity 缺省一律归一化为 null，供只读校验、focus/addTab 统一消费。 */
export interface NewTaskTargetResolution {
  workspacePath: string;
  workspaceIdentity: string | null;
}

/**
 * 解析新任务落点：请求显式带 targetWorkspace 时（跨项目发起已保存工作流）直接采用它，不再询问 workbench 焦点；
 * 否则惰性回退到 resolveWorkbenchNewTaskTarget。identity 缺省归一化为 null。
 */
export function resolveNewTaskTargetFromRequest(
  request: CreateTaskRequest | undefined,
  resolveFallback: () => WorkbenchNewTaskTarget | null,
): NewTaskTargetResolution | null {
  const targetWorkspace =
    typeof request === "string" || !request ? undefined : request.targetWorkspace;
  if (targetWorkspace) {
    return {
      workspacePath: targetWorkspace.workspacePath,
      workspaceIdentity: targetWorkspace.workspaceIdentity ?? null,
    };
  }
  const fallback = resolveFallback();
  if (!fallback) {
    return null;
  }
  return {
    workspacePath: fallback.workspacePath,
    workspaceIdentity: fallback.workspaceIdentity ?? null,
  };
}

export function useRootWorkspaceActions({
  intl,
  platform,
  services,
  tabStoreApi,
  addTab,
  activeWorkspacePath,
  activeWorkspaceIdentity,
  supportsSettings,
  isDesktop = false,
  allowOpenWorkspace,
  preferDirectoryBrowser,
  openDirectoryBrowser,
  onOpenRemoteConnection,
  openRemoteProjectWorkspace,
  workbenchGroupClientMode = "desktop-continuous",
}: {
  intl: ReturnType<typeof import("@/i18n/IntlProvider.js").useZCodeIntl>["intl"];
  platform: IPlatformService;
  services: IServiceAccessor;
  tabStoreApi: TabStore;
  addTab: TabStoreState["addTab"];
  activeWorkspacePath: string | null;
  activeWorkspaceIdentity: string | null;
  supportsSettings: boolean;
  isDesktop?: boolean;
  allowOpenWorkspace: NonNullable<RootProps["allowOpenWorkspace"]>;
  preferDirectoryBrowser: boolean;
  openDirectoryBrowser?: () => void;
  onOpenRemoteConnection?: (preference?: RemoteConnectionOpenPreference) => void;
  openRemoteProjectWorkspace?: (target: {
    hostId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    expectedMembershipId?: string;
    projectId: string | null;
    isCurrent?: () => boolean;
  }) => Promise<void>;
  workbenchGroupClientMode?: ZCodeTaskClientMode;
}) {
  const beginNavigation = useProjectWorkspaceNavigation(tabStoreApi);
  const requestConfirmation = useConfirmDialog();
  const [workspaceActionError, setWorkspaceActionError] = useState<string | null>(null);
  // Root 的远端装配依赖本 hook 返回的动作，函数引用每轮都会变化；它只用于点击执行，
  // 不应使整个新建入口失稳。与任务导航一致，读取最近已提交实现，并冻结本次操作的实现。
  const remoteProjectOpener = useRef(openRemoteProjectWorkspace);
  useLayoutEffect(() => {
    remoteProjectOpener.current = openRemoteProjectWorkspace;
  });

  useEffect(() => {
    useWorkbenchGroupStore.getState().configureClientMode(workbenchGroupClientMode);
    if (workbenchGroupClientMode === "desktop-continuous" && !isRendererReloadNavigation()) {
      // group/pane 是 renderer-local 持久化 UI 状态。app 冷启动如果直接
      // 激活它们，即使 activeTaskId=null 也会把历史 session 显示出来，违背启动草稿语义。
      // renderer reload 则保留恢复资格，用于输出中刷新续流。
      const workbenchState = useWorkbenchGroupStore.getState();
      const activeGroup = workbenchState.activeGroupId
        ? workbenchState.groups[workbenchState.activeGroupId]
        : null;
      const activeGroupWasRestored = Boolean(
        activeGroup &&
        [activeGroup.primaryBinding, ...Object.values(activeGroup.panes)].some(
          (binding) => binding.restoredUnvalidated,
        ),
      );
      if (activeGroupWasRestored) {
        workbenchState.deactivateActiveGroup();
      }
      if (hadPersistedPaneLayoutAtModuleLoad()) {
        usePaneLayoutStore.getState().resetToPrimaryPane();
      }
    }
  }, [workbenchGroupClientMode]);

  const composerClientNamespace = useComposerClientNamespace();
  const startDraftInWorkspace = useCallback(
    (workspacePath: string, workspaceIdentity?: string, options?: CreateTaskOptions) => {
      const projectId =
        options?.projectId !== undefined
          ? options.projectId
          : (readComposerWorkspaceScope(workspacePath, workspaceIdentity, composerClientNamespace)
              ?.projectId ?? null);
      const scope = resolveComposerScope(projectId, workspaceIdentity, composerClientNamespace);
      const savedDraft = readV4ComposerDraft(
        workspacePath,
        workspaceIdentity,
        V4_DRAFT_SCOPE_ROOT,
        scope,
      );
      const taskGroupId =
        options?.taskGroupId !== undefined
          ? options.taskGroupId
          : (savedDraft?.taskGroupId ?? null);
      rememberComposerWorkspaceScope(workspacePath, workspaceIdentity, scope);
      if (options?.draftId) bindPendingTaskDraft(scope, options.draftId, workspacePath);
      persistV4ComposerDraft(
        workspacePath,
        workspaceIdentity,
        V4_DRAFT_SCOPE_ROOT,
        {
          text: "",
          ...(options?.initialComposerDraft?.draft ?? savedDraft),
          projectId,
          taskGroupId,
        },
        scope,
      );
      if (workbenchGroupClientMode === "desktop-continuous") {
        useWorkbenchGroupStore.getState().deactivateActiveGroup();
        usePaneLayoutStore.getState().resetToPrimaryPane();
      }
      useZCodeSessionStore
        .getState()
        .startDraft(workspacePath, options?.provider, workspaceIdentity, {
          projectId,
          taskGroupId,
        });
      if (options?.initialComposerDraft) {
        stageV4ComposerDraftAttachments(
          workspacePath,
          workspaceIdentity,
          useZCodeSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
            .draftFocusVersion,
          options.initialComposerDraft,
        );
      }
      // 项目草稿只由接收目录的 Root 初始化；mention 的尾空格属于编辑内容。
      const initialPrompt = options?.initialPrompt;
      if (initialPrompt?.trim()) {
        const mention = options?.initialPromptMention;
        persistV4ComposerDraft(
          workspacePath,
          workspaceIdentity,
          V4_DRAFT_SCOPE_ROOT,
          {
            text: initialPrompt,
            projectId,
            taskGroupId,
            ...(mention ? { mention } : {}),
          },
          scope,
        );
        useZCodeSessionStore
          .getState()
          .requestComposerTextInsert(workspacePath, initialPrompt, workspaceIdentity, mention);
      }
    },
    [workbenchGroupClientMode, composerClientNamespace],
  );

  const startNewTaskFromActiveWorkspace = useCallback(
    async (source: string, request?: CreateTaskRequest) => {
      const openRemoteProjectWorkspace = remoteProjectOpener.current;
      const requestOptions: CreateTaskOptions =
        typeof request === "string" ? { provider: request } : { ...request };
      if (requestOptions.isCurrent?.() === false) return;
      const intent = beginNavigation();
      const isLatest = () => intent.isLatest() && requestOptions.isCurrent?.() !== false;
      const isCurrent = () => isLatest() && intent.isCurrent();
      try {
        // 分组、项目归属都可能异步返回；先冻结本次点击的目标和发起方，不能中途跟随活动 pane。
        const newTaskTarget = resolveNewTaskTargetFromRequest(requestOptions, () => {
          const { activeGroupId, groups } = useWorkbenchGroupStore.getState();
          return resolveWorkbenchNewTaskTarget({
            activeWorkspacePath,
            activeWorkspaceIdentity,
            activeGroup: activeGroupId ? (groups[activeGroupId] ?? null) : null,
            paneLayout: usePaneLayoutStore.getState(),
          });
        });
        let projectId = requestOptions.projectId ?? requestOptions.targetWorkspace?.projectId;
        let hostId = requestOptions.hostId ?? requestOptions.targetWorkspace?.hostId;
        const hasExplicitProject = "projectId" in requestOptions || Boolean(requestOptions.targetWorkspace?.projectId);
        if (!hasExplicitProject && newTaskTarget?.workspaceIdentity) {
          hostId = remoteHostIdFromWorkspaceIdentity(newTaskTarget.workspaceIdentity) ?? undefined;
          if (!hostId) throw new Error("project.host-identity-required");
        }
        const remote = Boolean(hostId && hostId !== "local");
        const membership = platform.prepareProjectWorkspace && hostId && remote
          ? await captureProjectMembership(
              services.remoteProjectService, hostId, requestOptions.remoteProjectMembershipId,
            )
          : undefined;
        if (!isCurrent()) return;
        if (
          requestOptions.taskGroupId === undefined &&
          requestOptions.projectId === undefined &&
          readProjectSidebarView() === "grouped" &&
          activeWorkspacePath
        ) {
          const originWorkspace = useZCodeSessionStore.getState().getWorkspaceState(
            activeWorkspacePath, activeWorkspaceIdentity ?? undefined,
          );
          const taskId = originWorkspace.activeTaskId;
          const structure = taskId ? await services.taskGroupService?.read() : undefined;
          if (!isCurrent()) return;
          requestOptions.taskGroupId = taskId
            ? (structure?.members.find(
                (member) => member.taskId === taskId &&
                  member.workspaceKey === getWorkspaceKey(activeWorkspacePath, activeWorkspaceIdentity),
              )?.groupId ?? null)
            : (originWorkspace.draftTaskGroupId ?? null);
        }
        if (!hasExplicitProject && newTaskTarget) {
          // 只按完整任务身份继承项目，不从 worktree 的执行目录推导项目。
          const workspace = useZCodeSessionStore
            .getState()
            .getWorkspaceState(
              newTaskTarget.workspacePath,
              newTaskTarget.workspaceIdentity ?? undefined,
            );
          const tree = workspace.activeTaskId
            ? await services.projectService?.readTree(hostId ? { hostId } : undefined)
            : undefined;
          if (!isCurrent()) return;
          if (workspace.activeTaskId && !tree) throw new Error("project.service-unavailable");
          projectId = workspace.activeTaskId
            ? (tree?.tasks.find(
                (task) =>
                  task.hostId === (hostId ?? "local") && task.taskId === workspace.activeTaskId &&
                  getWorkspaceKey(task.workspacePath, task.workspaceIdentity) ===
                    getWorkspaceKey(newTaskTarget.workspacePath, newTaskTarget.workspaceIdentity),
              )?.projectId ?? undefined)
            : (workspace.draftProjectId ?? undefined);
          if (projectId && !remote) {
            // 软删除保留历史 project_id；把它直接继承给新任务会报 not-found 并停在旧页。
            // 只继承同 Host 的有效项目，草稿也复验；读取失败仍报错，不冒充项目已删除。
            const projects = tree?.projects ?? (await services.projectService?.readProjects());
            if (!isCurrent()) return;
            if (!projects) throw new Error("project.service-unavailable");
            if (
              !projects.some(
                (project) =>
                  project.id === projectId && project.hostId === "local" && !project.deleted,
              )
            ) {
              logger.debug("[Root] 新任务不继承已删除的本地项目", { projectId });
              projectId = undefined;
            }
          }
          if (remote && !projectId) throw new Error("project.remote-project-required");
          if (membership) {
            await membership.check(projectId ?? null);
            if (!isCurrent()) return;
          }
        }
        const pendingDraft = !projectId && !remote
          ? ensurePendingTaskDraft(resolveComposerScope(null, undefined, composerClientNamespace))
          : null;
        const params = {
          ...(hostId ? { hostId } : {}),
          // 显式 local 与省略 Host 是同一入口，不能漏掉待发送身份而另建目录。
          ...(pendingDraft
            ? { draftId: pendingDraft.draftId, reuseDraft: Boolean(pendingDraft.workspacePath) }
            : {}),
        };
        let target;
        if (platform.prepareProjectWorkspace) {
          // 未归类必须显式发 null；Host 拒绝时不允许再调用 prepareSession 重试或改走旧绑定。
          const prepared = await prepareNavigationTarget(
            platform, { ...params, projectId: projectId ?? null }, projectId ?? null, membership, isCurrent,
          );
          if (!prepared || !isCurrent()) return;
          target = prepared.target;
          if (requestOptions.expectedWorkspaceKey &&
              getWorkspaceKey(target.workspacePath, target.workspaceIdentity) !== requestOptions.expectedWorkspaceKey)
            return;
          addTab(target.workspacePath, prepared.remoteOptions?.() ?? {
            workspacePurpose: target.projectId ? "project" : "conversation",
          });
        } else {
          if (!services.projectService) throw new Error("project.service-unavailable");
          target = await services.projectService.prepareSession({
            ...params,
            ...(projectId ? { projectId } : {}),
          });
          if (!isCurrent()) return;
          if (hostId && remote) {
            if (!target.workspaceIdentity || !openRemoteProjectWorkspace)
              throw new Error("project.remote-navigation-unavailable");
            await openRemoteProjectWorkspace({
              ...target,
              hostId,
              isCurrent,
              expectedMembershipId: requestOptions.remoteProjectMembershipId,
            });
            // 旧 opener 自身激活目标并初始化草稿，不能再用原 tab 判断；只向同一目标交接预填。
            const active = tabStoreApi.getState();
            if (!isLatest() || active.activeWorkspaceIdentity !== target.workspaceIdentity ||
                active.activeWorkspacePath !== target.workspacePath) return;
          } else {
            addTab(target.workspacePath, {
              workspacePurpose: target.projectId ? "project" : "conversation",
              ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
            });
          }
        }
        startDraftInWorkspace(target.workspacePath, target.workspaceIdentity, {
          ...requestOptions,
          ...(pendingDraft ? { draftId: pendingDraft.draftId } : {}),
          projectId: target.projectId,
        });
        requestOptions.onComplete?.();
        setWorkspaceActionError(null);
        logger.info(`[Root] ${source}`, {
          workspacePath: target.workspacePath,
          projectId: target.projectId,
        });
      } catch (error) {
        if (!isCurrent()) return;
        logger.error("[Root] 准备新任务失败", error);
        if (typeof request === "object" && request.onError) request.onError(error);
        else {
          // 原因：原错误状态无人展示，目录移走后顶部新建和快捷键只会静默失败。
          // 在仍有效的动作出口反馈；有 onError 的调用方继续负责展示，避免重复提示。
          // 手机 bridge 返回普通错误对象，不能用 instanceof Error 丢掉 message。
          const message =
            error &&
            typeof error === "object" &&
            "message" in error &&
            typeof error.message === "string"
              ? error.message
              : String(error);
          // 远程 workspace 报错带公开错误码时按码翻译，不再原样显示 message（见 formatRemoteWorkspaceActionError）。
          toast(
            message === "project.primaryRootMissing" || message === "project.primaryRootUnavailable"
              ? intl.formatMessage({ id: message })
              : formatRemoteWorkspaceActionError(error, intl.formatMessage),
          );
        }
      }
    },
    [
      beginNavigation,
      platform,
      services.projectService,
      services.remoteProjectService,
      services.taskGroupService,
      intl,
      composerClientNamespace,
      activeWorkspacePath,
      activeWorkspaceIdentity,
      tabStoreApi,
      addTab,
      startDraftInWorkspace,
    ],
  );

  const {
    handleSelectConversationWorkspace,
    handleResolveConversationWorkspace,
    handleEnsureConversationWorkspace,
    handleCreateConversationTask,
  } = useConversationWorkspaceActions({
    services,
    addTab,
    createTask: startNewTaskFromActiveWorkspace,
    setWorkspaceActionError,
  });

  const handleSelectProject = useCallback(
    async (path: string, activateOtherWindow = true) => {
      logger.info("[Root] handleSelectProject called with path:", path);
      const { isCurrent } = beginNavigation();
      try {
        const wslUncWorkspace = parseWslUncWorkspacePath(path);
        if (wslUncWorkspace && onOpenRemoteConnection) {
          const shouldOpenWslConnection = await requestConfirmation({
            title: intl.formatMessage({ id: "workspace.wslUncPrompt.title" }),
            description: intl.formatMessage(
              { id: "workspace.wslUncPrompt.description" },
              {
                path,
              },
            ),
            confirmLabel: intl.formatMessage({ id: "workspace.wslUncPrompt.openWsl" }),
            cancelLabel: intl.formatMessage({ id: "workspace.wslUncPrompt.continuePath" }),
          });
          if (!isCurrent()) return;
          if (shouldOpenWslConnection) {
            logger.info("[Root] 用户选择通过 WSL 远程连接打开 UNC 工作区", {
              distro: wslUncWorkspace.distro,
              path,
            });
            onOpenRemoteConnection({
              preferredKind: "wsl",
              preferredWslDistro: wslUncWorkspace.distro,
            });
            return;
          }
        }

        if (!isCurrent()) return;
        // 项目模型迁移后，单独 addTab 不再赋予项目归属。桌面目录入口必须先由
        // Host 原子复用/创建项目，再初始化草稿，不能沿用该目录的旧草稿归属。
        let projectId: string | undefined;
        if (isDesktop) {
          if (!services.projectService) throw new Error("project.service-unavailable");
          projectId = (
            await services.projectService.saveProject({ roots: [path], reuseExistingRoot: true })
          ).id;
        }
        if (!isCurrent()) return;
        // 桌面端：检查是否已有其他窗口打开了该目录，如果是则激活该窗口对应 tab
        const result = activateOtherWindow
          ? await platform.activateOrSetWorkspace(path)
          : { activated: false };
        if (!isCurrent()) return;
        if (result.activated) {
          logger.info("[Root] 目录已在其他窗口打开，已激活该窗口对应 tab，跳过重复打开");
          return;
        }

        // 新增 tab（如果已在本窗口打开则激活它）
        addTab(path);
        // 打开 workspace 是 workspace-only 意图，不是“继续上次会话”。
        // 即使命中已存在 tab，也必须清掉该 workspace 的 activeTaskId 并回到单 pane 草稿。
        startDraftInWorkspace(path, undefined, projectId ? { projectId } : undefined);
        setWorkspaceActionError(null);
        logger.info("[Root] 已打开目录", { path, projectId });
      } catch (err) {
        if (!isCurrent()) return;
        logger.error("[Root] handleSelectProject error:", err);
        setWorkspaceActionError(err instanceof Error ? err.message : String(err));
      }
    },
    [
      beginNavigation,
      addTab,
      intl,
      onOpenRemoteConnection,
      platform,
      requestConfirmation,
      services.projectService,
      isDesktop,
      startDraftInWorkspace,
    ],
  );

  const handleOpenWorkspace = useCallback(() => {
    if (!allowOpenWorkspace) {
      // Web 远程控制当前只保证“进入 desktop 已打开的 workspace”。
      // 之前这里继续放开“打开工作区”，用户会被带进打开工作区中间页，
      // 但后续的新工作区/新会话链路并没有在 Web 远程控制模式里补齐，看起来就像页面一直卡住。
      // 这里直接拦掉入口，避免把用户带进半支持状态。
      logger.info("[Root] 当前模式不支持打开其他工作区，已忽略请求");
      return;
    }
    setWorkspaceActionError(null);

    if (preferDirectoryBrowser) {
      void openFolderFromWorkspaceEntry({
        preferDirectoryBrowser,
        openDirectoryBrowser,
        selectDirectory: () => platform.selectDirectory(),
        onSelectProject: (path) => {
          void handleSelectProject(path);
        },
      });
      return;
    }

    // 打开工作区中间页作为“新标签页”会在启动空态、Cmd/Ctrl+O
    // 和菜单打开工作区时抢占整页。现在打开工作区只保留为动作：本地优先直接弹系统目录选择，
    // 不再进入中间页面；不支持系统目录选择的壳层由启动兜底负责创建默认 workspace。
    if (!supportsSettings) {
      void handleEnsureConversationWorkspace().catch((error) => {
        logger.error("[Root] 创建对话 workspace 失败", { error });
      });
      return;
    }

    void openFolderFromWorkspaceEntry({
      selectDirectory: () => platform.selectDirectory(),
      onSelectProject: (path) => {
        void handleSelectProject(path);
      },
    });
  }, [
    allowOpenWorkspace,
    handleEnsureConversationWorkspace,
    handleSelectProject,
    openDirectoryBrowser,
    platform,
    preferDirectoryBrowser,
    supportsSettings,
  ]);

  const handleOpenFolderFromWorkspaceMenu = useCallback(() => {
    if (!allowOpenWorkspace) {
      logger.info("[Root] 当前模式不支持从空态菜单打开文件夹，已忽略请求");
      return;
    }

    // 空态 workspace 菜单的 Open folder 需要复用根级打开工作区动作。
    // 因此这里调用同一个入口函数，只把 Root 里的 selectDirectory 与项目选择回调注入进去。
    if (preferDirectoryBrowser) {
      void openFolderFromWorkspaceEntry({
        preferDirectoryBrowser,
        openDirectoryBrowser,
        selectDirectory: () => platform.selectDirectory(),
        onSelectProject: (path) => {
          void handleSelectProject(path);
        },
      });
      return;
    }

    if (!supportsSettings) {
      void handleEnsureConversationWorkspace().catch((error) => {
        logger.error("[Root] 从空态菜单创建对话 workspace 失败", { error });
      });
      return;
    }

    void openFolderFromWorkspaceEntry({
      selectDirectory: () => platform.selectDirectory(),
      onSelectProject: (path) => {
        void handleSelectProject(path);
      },
    });
  }, [
    allowOpenWorkspace,
    handleEnsureConversationWorkspace,
    handleSelectProject,
    openDirectoryBrowser,
    platform,
    preferDirectoryBrowser,
    supportsSettings,
  ]);

  const handleCreateTask = useCallback(
    (request?: CreateTaskRequest) => {
      return startNewTaskFromActiveWorkspace("sidebar new task", request);
    },
    [startNewTaskFromActiveWorkspace],
  );

  const handleBackFromSettings = useCallback(() => {
    if (!activeWorkspacePath) {
      return;
    }

    // 设置页返回最近 workspace 时不能只按 path 激活。
    // 同一路径可能存在不同远端身份，丢掉 activeWorkspaceIdentity 会把远程工作区切到 path-only 桶。
    const activated = tabStoreApi
      .getState()
      .activateTabByPath(
        activeWorkspacePath,
        activeWorkspaceIdentity ? { workspaceIdentity: activeWorkspaceIdentity } : undefined,
      );
    const taskId = useZCodeSessionStore
      .getState()
      .getWorkspaceState(activeWorkspacePath, activeWorkspaceIdentity ?? undefined).activeTaskId;
    if (activated && taskId) {
      notifyTaskNavigationCommitted({
        workspacePath: activeWorkspacePath,
        workspaceIdentity: activeWorkspaceIdentity ?? undefined,
        taskId,
      });
    }
  }, [activeWorkspaceIdentity, activeWorkspacePath, tabStoreApi]);

  // 设置页（分享管理）跳到指定会话：与自动化「打开会话」共用 workspace 解析，
  // 远程 tab 未打开时 fail-closed，不凭 identity 伪造远程 tab。
  const handleOpenTaskFromSettings = useCallback(
    (target: { workspacePath: string; workspaceIdentity?: string; taskId: string }) => {
      const workspaceResult = ensureTaskNavigationWorkspace({
        workspacePath: target.workspacePath,
        workspaceIdentity: target.workspaceIdentity,
        activateTabByPath: (workspacePath, options) =>
          tabStoreApi.getState().activateTabByPath(workspacePath, options),
        addLocalWorkspaceTab: (workspacePath) => addTab(workspacePath),
      });
      if (!workspaceResult.accepted) {
        logger.warn("[Root] open task from settings rejected", {
          reason: workspaceResult.reason,
        });
        toast(intl.formatMessage({ id: "automations.runs.openSessionFailed" }));
        return;
      }
      useZCodeSessionStore
        .getState()
        .setActiveTaskId(target.workspacePath, target.taskId, target.workspaceIdentity);
      notifyTaskNavigationCommitted(target);
    },
    [addTab, intl, tabStoreApi],
  );

  return {
    workspaceActionError,
    setWorkspaceActionError,
    startDraftInWorkspace,
    startNewTaskFromActiveWorkspace,
    handleSelectProject,
    handleSelectConversationWorkspace,
    handleResolveConversationWorkspace,
    handleEnsureConversationWorkspace,
    handleCreateConversationTask,
    handleOpenWorkspace,
    handleOpenFolderFromWorkspaceMenu,
    handleCreateTask,
    handleBackFromSettings,
    handleOpenTaskFromSettings,
  };
}
