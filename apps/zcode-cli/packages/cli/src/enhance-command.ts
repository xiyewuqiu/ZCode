import { randomUUID } from "node:crypto";
import type { CliPromptEnhancerService } from "@zcode/bootstrap";
import { disposeContextEngines } from "@zcode/core";
import type { GlobalOptions, RunContext } from "@zcode/shared-types";
import type { PromptEnhanceRequest, PromptEnhanceResultMetadata } from "@zcode/shared";
import { prepareCliWorkspace } from "./env.js";
import type { RunDependencies } from "./cli-types.js";
import { createCliPromptEnhancerService } from "./prompt-enhancer-service.js";
import { registerCliShutdownHandlers } from "./shutdown.js";
import { createTuiSubmitPrompt } from "./tui-prompt-handler.js";
import { createCliModeState } from "./tui-command-state.js";
import { resolveTuiStartupLocale } from "./tui-startup-locale.js";
import { DEFAULT_CLI_WORKFLOW_MODE } from "./workflow-mode.js";

const EMPTY_ENHANCE_ERROR = "--enhance requires non-empty text.";
const UNAVAILABLE_ENHANCE_ERROR =
  "Prompt enhancement is unavailable: the ZCode app could not be prepared.";

type EnhanceEventSubscription = ReturnType<CliPromptEnhancerService["onDidEnhanceEvent"]>;

/** 只显示服务确认的降级原因；不回显检索词、文件、原文或外部 URL。 */
function evidenceNotice(metadata?: PromptEnhanceResultMetadata): string {
  const reasons: string[] = [];
  if (metadata?.indexStatus) reasons.push(`index=${metadata.indexStatus}`);
  if (metadata?.externalRetrievalStatus && metadata.externalRetrievalStatus !== "used") {
    reasons.push(`external=${metadata.externalRetrievalStatus}`);
  }
  const stripped = (metadata?.strippedCitationCount ?? 0) + (metadata?.strippedExternalUrlCount ?? 0);
  if (stripped > 0) reasons.push(`unverified references removed=${stripped}`);
  return reasons.join(", ");
}

/**
 * `zcode --enhance "<prompt>"`：复用共享 Prompt Enhancer（或 CLI 薄适配），
 * 把结果写到 stdout 后退出。不创建 TUI、不提交会话回合。
 */
export async function runEnhanceCommand(
  ctx: RunContext,
  draft: string,
  options: GlobalOptions,
  deps: RunDependencies,
  version: string,
): Promise<number> {
  const text = draft.trim();
  if (text.length === 0) {
    ctx.stderr.write(`${EMPTY_ENHANCE_ERROR}\n`);
    return 1;
  }

  let workspace: ReturnType<typeof prepareCliWorkspace> | undefined;
  try {
    // 注入服务自行持有环境与索引；只有本地执行路径需要在首次检索前准备工作区。
    if (!deps.promptEnhancerService) workspace = prepareCliWorkspace(deps);
  } catch (error) {
    ctx.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const workspacePath = workspace?.workingDirectory ?? (deps.cwd ?? process.cwd)();
  // 共享实现缺席时，复用 TUI 的 lazy App 装配：Provider Registry、模型选择与 App
  // 生命周期都只有这一条路径；注入共享实现时不创建多余 App。
  const promptHandler = deps.promptEnhancerService
    ? undefined
    : createTuiSubmitPrompt(
        deps,
        createCliModeState("yolo"),
        version,
        { continueSession: false },
        options.locale,
        options.detectedLocale,
        resolveTuiStartupLocale({ deps, options, workingDirectory: workspacePath }),
        undefined,
        false,
        "off",
        undefined,
        undefined,
        DEFAULT_CLI_WORKFLOW_MODE,
        false,
        true,
        undefined,
        workspace,
      );
  const enhancer =
    deps.promptEnhancerService ??
    createCliPromptEnhancerService({
      contextIndexRoot: workspace?.contextIndexRoot,
      generateText: async (input) => {
        const enhancePrompt = promptHandler?.enhancePrompt;
        if (!enhancePrompt) throw new Error(UNAVAILABLE_ENHANCE_ERROR);
        return await enhancePrompt(input);
      },
    });

  let subscription: EnhanceEventSubscription | undefined;
  let unregisterShutdownHandlers: (() => void) | undefined;
  let cleanupPromise: Promise<void> | undefined;
  // 信号退出与请求终态会同时进清理；二者只归还一次本次命令的资源。
  const cleanup = () => (cleanupPromise ??= (async () => {
    // 注入服务和它的共享索引由宿主拥有；单次命令只能取消本请求，不能关闭其它消费方的引擎。
    if (!promptHandler) return;
    try {
      await promptHandler.close?.();
    } finally {
      await disposeContextEngines();
    }
  })());
  try {
    const requestId = randomUUID();
    const request: PromptEnhanceRequest = {
      requestId,
      workspacePath,
      draft: text,
      ...(options.locale ? { locale: options.locale } : {}),
    };
    const completion = Promise.withResolvers<{ text: string; metadata?: PromptEnhanceResultMetadata }>();
    let active = true;
    let interrupted = false;
    const fail = (error: unknown) => {
      if (!active) return;
      active = false;
      completion.reject(error);
    };
    subscription = enhancer.onDidEnhanceEvent((event) => {
      if (!active || event.requestId !== requestId) return;
      if (event.type === "error") fail(new Error(event.message));
      if (event.type === "done") {
        if (!event.text?.trim()) return fail(new Error("The model returned an empty prompt."));
        active = false;
        completion.resolve(event);
      }
    });

    unregisterShutdownHandlers = registerCliShutdownHandlers({
      abort: () => {
        // done 结算与 stdout 写入之间还有一次微任务切换；退出优先，但不重复取消已终态的服务。
        interrupted = true;
        if (!active) return;
        // 先封口再通知服务，防止同步回调或不响应取消的旧实现继续向管道交付正文。
        fail(new Error("cancelled"));
        try {
          enhancer.cancel(requestId);
        } catch {
          // 已标记取消；不能因外部服务异常阻断进程清理。
        }
      },
      cleanup,
      cleanupTimeoutMs: deps.shutdownCleanupTimeoutMs,
      exitProcess: deps.exitProcess,
      process: deps.shutdownProcess,
    });

    // enhance 可能仅通知受理，也可能在终态后才返回；不能让迟到的 reject 翻转已提交的结果。
    try {
      if (active) void enhancer.enhance(request).catch(fail);
    } catch (error) {
      fail(error);
    }
    // stdout 不可撤回。预览可能含被守卫剥除的引用，管道只能收到一次权威终稿。
    const result = await completion.promise;
    if (interrupted) throw new Error("cancelled");
    const notice = evidenceNotice(result.metadata);
    if (notice) ctx.stderr.write(`Prompt enhancement used limited evidence: ${notice}\n`);
    ctx.stdout.write(`${result.text}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`Error: ${message}\n`);
    if (options.verbose && error instanceof Error && error.stack) {
      ctx.stderr.write(`${error.stack}\n`);
    }
    return 1;
  } finally {
    unregisterShutdownHandlers?.();
    try {
      if (typeof subscription === "function") subscription();
      else subscription?.dispose();
    } finally {
      await cleanup();
    }
  }
}
