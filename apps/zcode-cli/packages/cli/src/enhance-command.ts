import { randomUUID } from "node:crypto";
import type { CliPromptEnhancerService } from "@zcode/bootstrap";
import { disposeContextEngines } from "@zcode/core";
import type { GlobalOptions, RunContext } from "@zcode/shared-types";
import type { PromptEnhanceRequest } from "@zcode/shared";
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

  const workspacePath = (deps.cwd ?? process.cwd)();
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
      );
  const enhancer =
    deps.promptEnhancerService ??
    createCliPromptEnhancerService({
      generateText: async ({ messages, tools, stream, onTextDelta, abortSignal }) => {
        const enhancePrompt = promptHandler?.enhancePrompt;
        if (!enhancePrompt) throw new Error(UNAVAILABLE_ENHANCE_ERROR);
        return await enhancePrompt({ messages, tools, stream, onTextDelta, abortSignal });
      },
    });

  let subscription: EnhanceEventSubscription | undefined;
  let unregisterShutdownHandlers: (() => void) | undefined;
  try {
    const requestId = randomUUID();
    const request: PromptEnhanceRequest = {
      requestId,
      workspacePath,
      draft: text,
      ...(options.locale ? { locale: options.locale } : {}),
    };
    const completion = Promise.withResolvers<number>();
    let streamed = "";
    subscription = enhancer.onDidEnhanceEvent((event) => {
      if (event.requestId !== requestId) return;
      switch (event.type) {
        case "started":
          return;
        case "delta":
          streamed += event.text;
          ctx.stdout.write(event.text);
          return;
        case "done": {
          // delta 是增量文本，done.text 是权威结果；两者不一致时补齐/纠正 stdout。
          if (event.text !== streamed) {
            if (event.text.startsWith(streamed)) ctx.stdout.write(event.text.slice(streamed.length));
            else ctx.stdout.write(`\n${event.text}`);
          }
          ctx.stdout.write("\n");
          completion.resolve(0);
          return;
        }
        case "error":
          completion.reject(new Error(event.message));
          return;
      }
    });

    unregisterShutdownHandlers = registerCliShutdownHandlers({
      abort: () => {
        enhancer.cancel(requestId);
      },
      cleanup: async () => {
        await promptHandler?.close?.();
        // 进程级 workspace engine 注册表只在这里释放一次；--enhance 本身不建会话回合。
        await disposeContextEngines();
      },
      cleanupTimeoutMs: deps.shutdownCleanupTimeoutMs,
      exitProcess: deps.exitProcess,
      process: deps.shutdownProcess,
    });

    try {
      await enhancer.enhance(request);
    } catch (error) {
      completion.reject(error);
    }
    return await completion.promise;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`Error: ${message}\n`);
    if (options.verbose && error instanceof Error && error.stack) {
      ctx.stderr.write(`${error.stack}\n`);
    }
    return 1;
  } finally {
    unregisterShutdownHandlers?.();
    if (subscription) {
      if (typeof subscription === "function") subscription();
      else subscription.dispose();
    }
    await promptHandler?.close?.();
    // CLI 正常退出：释放进程级 workspace engine 注册表（幂等）。
    await disposeContextEngines();
  }
}
