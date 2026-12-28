import type { ZCodeCopy } from "../types.js";

export const enUS: ZCodeCopy = {
  locale: "en-US",
  cli: {
    errors: {
      localeUnsupported: (value) =>
        `Unsupported --locale value: ${value}. Supported locales: en-US, zh-CN, auto.`,
    },
    // 修复原因（2026-12-28）：缺少英文摘要会让进程帮助回退到共享文案，遗漏 CLI 特有的限制。
    slashCommandSummaries: {
      help: "Show help for slash commands",
      login: "Choose a Coding Plan sign-in method",
      logout: "Remove shared Z.AI login credentials",
      compact: "Compact the current conversation with optional instructions",
      init: "Create or update workspace instructions in AGENTS.md",
      expert: "Run or manage expert workflows",
      effort: "View or change reasoning effort for this session",
      dwf: "List or cancel runs; resume only when dynamic workflows are enabled",
      fork: "Fork a new session from a workspace checkpoint",
      locale: "View or change the UI language",
      mcp: "View or manage MCP servers",
      plugins: "Open the plugin manager",
      mode: "View or change the permission mode",
      model: "View or change the model for this session",
      new: "Start a new session in the TUI",
      resume: "Select or resume a saved session",
      rewind: "View or restore workspace checkpoints",
      skill: "List skills or choose one to load for the next request",
      goal: "View or set the goal for this session",
      workflow: "Design and launch a dynamic workflow for a task",
      enhance: "Enhance the current prompt draft and return it to the editor without submitting it",
    },
    help: (version, slashCommands = "  Use /help in the TUI to list available commands.") => `zcode ${version}

Usage:
  zcode [command] [options]

With no command, zcode opens the full-screen TUI.

Commands:
  app-server  Run the ZCode Protocol stdio server (alias: agent-server)
    --stdio  Use stdio transport; --prepare-storage  Prepare storage only
  commands [list|inspect <name>]  List or inspect custom slash commands
  doctor     Inspect runtime and packaging assumptions
  help       Show command-line help
  hooks trust [status|review|grant|revoke]  Manage workspace hook trust; see hooks trust --help
  login [zai|bigmodel]  Sign in through browser authorization
  logout     Remove the shared Z.AI login credentials
  plan       Manage a workspace plan: create|validate|show|claim|checkpoint|fail|recover|complete|amend
  plan run <planId> [<taskId> <actorId> <expectedVersion>] --workflow-mode onDemand
  plugins    Manage plugins and marketplaces (\`plugins list|install|uninstall|enable|disable|update|validate|marketplace ...\`; alias: plugin)
  skills [list|inspect <name>]  List or inspect local skills
  tui        Open the terminal UI
  version    Print the CLI version

Options:
  -h, --help       Show help
  -v, --version    Show version
  -p, --prompt <text>  Run a single prompt without opening the TUI
  --enhance <text>  Enhance a prompt and print the result without starting a session
  --memory-bench   With --prompt, enable automatic Memory extraction and wait before exiting (requires Memory enabled)
  --browser-use <mode> Enable Browser Use backend (supported: headless)
  --surface <surface>  Presentation surface for headless prompts/app-server: terminal or desktop
  --browser-executable <path> Chrome/Chromium executable for headless Browser Use
  --browser-state <path> Playwright storage state injected into headless Browser Use sessions
  --no-browser-state Skip the default browser state file (~/.zcode/cli/browser-state.json)
  --attach <path>  Attach a local file to --prompt; repeat for multiple files
  --cwd <path>     Run this command from the given directory
  --disallowed-tools, --disallowedTools <tools...>
    Remove whole tools for this prompt/TUI run only; saved settings are unchanged.
    Comma or space-separated tool names, e.g. "Bash Edit".
    "Bash(git *)" removes all of Bash; command patterns are not matched.
  --toolsearch-mode <auto|native|local|off> ToolSearch mode (default: off; this launch only)
  --total-tokens-reminder <on|off> Token budget reminder for --prompt, --target, or TUI (default: off; this launch only)
  --agent-always-background <on|off> Always run subagents in the background for --prompt, --target, or TUI (default: on; this launch only)
  --force-mcs      Force mid-conversation system projection for Anthropic providers
  --locale <locale>  UI locale: en-US, zh-CN, or auto
  --mode <mode>    Permission mode for prompts: build, edit, plan, yolo, or guarded (default: yolo for --prompt)
  --resume <sessionId>  Resume a persisted session by sessionId (sess_...)
  --target <text>  Run or set the session goal in headless mode
  --target-replace Replace any existing session goal set by --target
  --workflow-mode <mode>  Dynamic workflows for --prompt, --target, TUI and plan run: disabled, onDemand, or alwaysOn (default: disabled)
  -c, --continue        Resume the latest session for the current directory
  --json           Print machine-readable JSON where supported
  --output-format <text|json|stream-json>  Standalone prompt output; overrides --json
  --no-browser     Print the OAuth URL without opening a browser
  --no-color       Disable ANSI colors
  --verbose        Print extra diagnostic detail

Plugin options:
  -s, --scope <user|project>  Select plugin scope
  --available  Include the marketplace catalog in lists; -a, --all  Disable all plugins
  --keep-data  Keep data on uninstall; -f, --force  Skip uninstall confirmation
  --sparse <path>  Check out a path when adding a marketplace; repeat for multiple paths

Service sessions:
  zcode attach <sessionId> [--read-only]  Attach to a service session; exit detaches only
  --service --list-sessions [--json]  List service tasks read-only; use /reconnect after disconnecting in TUI
  --service | --standalone  Require the service or run locally; service -p returns admission only
  --workspace-identity <identity> --remote-session-id <id>  Remote binding (both required)
  Discovery: ZCODE_EXTERNAL_API_TOKEN, optional ZCODE_EXTERNAL_API_HOST / ZCODE_EXTERNAL_API_PORT

Slash Commands:
${slashCommands}
`,
  },
  tui: {
    approval: {
      fromSession: (sessionId) => `From background session ${sessionId}`,
    },
    copy: {
      copied: "Copied selected text to clipboard.",
      failed: "Could not copy selected text.",
      unavailable: "Text clipboard copy is not available in this terminal.",
    },
    attachment: {
      readOnly: "Read-only · You can still view this session and new messages.",
      offline: "Messages may be out of date. Run /reconnect to observe again.",
      reconnecting: "Reconnecting...",
      writeDenied: "Read-only service attachment; sending is unavailable.",
      outcomeUnknown: (commandId) =>
        `Service outcome unknown (${commandId}). Verify on the original service before sending again.`,
    },
    effort: {
      disabled: "disabled",
      enabled: "enabled",
    },
    input: {
      activeStatusHint: "esc to interrupt",
      busyPlaceholder: "Type to queue input",
      placeholder: "Type a prompt",
      queuedMore: (count) => `+ ${count} more queued`,
      queuedSubmitHint: "Submitted after the next tool call.",
      queuedTitle: (count) => ` Queue (${count}) `,
      title: "Input",
      noHistorySource: "No input history source is configured.",
      noPreviousInput: "No previous input for this project.",
      restoredPreviousInput: "Restored previous input.",
      restoredPreviousInputWithAttachments: (count) =>
        `Restored previous input with ${count} attachment(s).`,
      restorePreviousInputFailed: "Could not restore previous input.",
      typePrompt: "Type a question and press Enter.",
    },
    loginRequired: {
      help: "Use /model to view models, or /login to connect a Coding Plan account.",
      message: "No available models. Configure a provider or sign in with /login.",
      status: "No available models. Configure a provider or sign in with /login.",
      title: "model setup required",
    },
    loginSetup: {
      emptyMessage: "No login options are available.",
      help: "Use Up/Down to choose, Enter to select.",
      options: {
        bigmodelApiKey: {
          inputPrimary: "Enter BigModel Coding Plan API Key",
          inputSecondary: "Paste the key here. It is hidden while typing.",
          primary: "BigModel Coding Plan API Key",
          secondary: "Paste a Coding Plan API key manually.",
        },
        bigmodelOauth: {
          pendingPrimary: "Waiting for BigModel authorization",
          pendingSecondary:
            "Complete sign-in in your browser. Authorization is detected automatically.",
          primary: "BigModel Coding Plan",
          secondary: "Open browser login; authorization is detected automatically.",
        },
        zaiApiKey: {
          inputPrimary: "Enter Z.AI Coding Plan API Key",
          inputSecondary: "Paste the key here. It is hidden while typing.",
          primary: "Z.AI Coding Plan API Key",
          secondary: "Paste a Coding Plan API key manually.",
        },
        zaiOauth: {
          pendingPrimary: "Waiting for Z.AI authorization",
          pendingSecondary:
            "Complete sign-in in your browser. I will continue when authorization finishes.",
          primary: "Z.AI Coding Plan",
          secondary: "Open browser login and create a Coding Plan API key.",
        },
      },
      pending: {
        cancelStatus: "Login cancelled. Choose a setup method.",
        help: "Esc cancels and returns to setup choices.",
        status: "Waiting for browser authorization...",
      },
      input: {
        cancelStatus: "API key entry cancelled. Choose a setup method.",
        clearStatus: "API key input cleared.",
        emptyStatus: "API key is required.",
        help: "Enter saves the key. Esc returns to setup choices.",
        placeholder: "Paste API key",
        status: "Enter the API key, then press Enter.",
        submitStatus: "Saving API key...",
      },
      prompt: "Choose a login or API key setup method.",
      response: "Choose how to set up a Coding Plan provider.",
      title: "Set Up Coding Plan",
    },
    model: {
      requestFailed: (message) => `Model request failed: ${message}`,
      responseReceived: "Model response received.",
      responseReceivedWithTokens: (tokens) => `Model response received. ${tokens} tokens.`,
      retryScheduled: ({ attempt, delay, maxAttempts, reason }) =>
        `Retrying model request ${attempt}/${Math.max(1, maxAttempts - 1)} in ${delay}: ${reason}`,
      streamStalled: "Model stream stalled.",
    },
    sidebar: {
      subagents: {
        title: "Subagents",
        empty: "No subagents yet.",
        emptyOutput: "No output yet.",
        back: "← Main conversation",
        readonly: "Read-only · Esc to return",
        loading: "Loading subagent output...",
        unavailable: "Subagent output unavailable.",
        retry: "Retry",
        more: "Load more",
        pendingMain: "Main conversation needs your input — return to respond",
        ended: (count) => `Ended (${count})`,
        status: {
          running: "running",
          waiting: "waiting",
          blocked: "blocked",
          success: "completed",
          failed: "failed",
          cancelled: "cancelled",
          lost: "lost",
        },
      },
      api: {
        empty: "No API calls yet.",
        model: "Model",
        more: (count) => `+${count} more`,
        requests: "Requests",
        server: "Server",
      },
      cache: {
        hit: "hit",
        lastHit: "last hit",
        lastMiss: "last miss",
        readWrite: ({ read, write }) => `${read} read / ${write} write`,
        total: "total",
      },
      context: {
        cache: "Cache",
        cacheReadWrite: "Cache R/W",
        inputOutput: "I/O",
        reason: "Reason",
        tokens: "Tokens",
        used: "Used",
        window: "Window",
      },
      modifiedFiles: {
        empty: "No file changes yet.",
        more: (count) => `+${count} more`,
      },
      mcp: {
        empty: "No MCP servers configured.",
        loadFailed: "MCP status unavailable.",
        loading: "Loading MCP status...",
        more: (count) => `+${count} more`,
        servers: "Servers",
        status: {
          connected: "connected",
          connecting: "connecting",
          disabled: "disabled",
          disconnected: "disconnected",
          failed: "failed",
          untrusted: "untrusted",
        },
        summary: ({ connected, total }) => `${connected}/${total} connected`,
        tools: (count) => `${count} ${count === 1 ? "tool" : "tools"}`,
      },
      request: {
        complete: "complete",
        error: "error",
        errorWithStatus: (statusCode) => `error ${statusCode}`,
        pending: "pending",
      },
      status: {
        last: "Last",
      },
      run: {
        draft: "Draft",
        draftChars: (count) => `${count} chars`,
        draftEmpty: "empty",
        messages: "Messages",
        mode: "Mode",
        model: "Model",
        provider: "Provider",
        thought: "Thought",
        trace: "Trace",
        turn: "Turn",
        workspace: "Workspace",
      },
      sections: {
        apis: "APIs",
        context: "Context",
        mcp: "MCP",
        modifiedFiles: "Modified Files",
        run: "Run",
        status: "Status",
        todos: "Todos",
      },
      shellSubtitle: "OpenTUI shell",
      title: "Sidebar",
      todos: {
        empty: "No todos yet.",
        more: (count) => `+${count} more`,
        progress: "Progress",
      },
    },
    status: {
      compactFailed: "Context compression failed.",
      compacted: "Conversation compacted.",
      compacting: "Compressing context...",
      interruptedStreamDiscarded: "Interrupted model stream discarded.",
      modelCalling: "Calling model...",
      permissionRequested: (toolName) => `Permission requested for ${toolName}.`,
      permissionResolved: (toolName) => `Permission resolved for ${toolName}.`,
      ready: "Ready.",
      recoveringStream: "Recovering interrupted model stream...",
      retryingStream: "Retrying model stream...",
      sessionResumed: "Session resumed.",
      targetChanged: (action) => `Target ${action}.`,
      thinking: "Thinking...",
      toolCompleted: (toolName) => `Tool ${toolName} completed.`,
      toolFailed: (toolName) => `Tool ${toolName} failed.`,
      toolPending: (toolName) => `Tool ${toolName} pending.`,
      toolRunning: (toolName) => `Tool ${toolName} running.`,
      turnFailed: "Turn failed.",
    },
    terminal: {
      requiresInteractive: "TUI requires an interactive terminal.",
      starting: "Starting ZCode... Ctrl+C to exit",
    },
    transcript: {
      compact: {
        completed: "Context compressed",
        failed: "Context compression failed",
        interrupted: "Context compression interrupted",
        retry: (command) => `Ctrl-R to retry ${command}`,
        retrying: ({ attempt, maxAttempts }) =>
          maxAttempts > 0
            ? `Retrying context compression (${attempt}/${maxAttempts})`
            : "Retrying context compression",
        skipped: "Context is up to date; no compression needed",
        started: "Compressing context",
      },
      roles: {
        agent: "Agent",
        system: "System",
        user: "User",
      },
      thought: {
        complete: "Thought",
        thinking: "Thinking...",
      },
      title: "Transcript",
      workflow: {
        actors: "actors:",
        actorRow: ({ name, status }) => `${name} - ${status}`,
        usage: ({ spentTokens }) => `usage: ${spentTokens} tokens`,
        collapsed: ({ label, status, nodesSettled, nodesTotal }) =>
          `Workflow ${label} - ${status} (${nodesSettled}/${nodesTotal} steps)`,
        error: (message) => `error: ${message}`,
        expandHint: "+ to expand",
        collapseHint: "- to collapse",
        log: "log:",
        nodes: ({ nodesSettled, nodesTotal }) => `${nodesSettled}/${nodesTotal} steps settled`,
        result: (preview) => `result: ${preview}`,
        status: {
          completed: "completed",
          errored: "errored",
          pending: "pending",
          running: "running",
          stopped: "stopped",
        },
        stopReason: {
          user: "by you",
          model: "by the agent",
          provider: "model error",
          interrupted: "process exited",
          superseded: "superseded by an amended run",
        },
        truncated: "(truncated - full history in the run journal)",
        interruptedNotice: ({ label, runId }) =>
          `Workflow ${label} was interrupted and can be resumed: /dwf resume ${runId}`,
      },
    },
    selection: {
      defaultHelp: "Enter selects, Esc cancels",
      disabled: (reason) => ` [disabled: ${reason}]`,
      filterLine: ({ filter, help }) =>
        `filter: ${filter || "-"} | ${help ?? "Enter selects, Esc cancels"}`,
      noFilter: "-",
    },
    fileMention: {
      empty: "No matching workspace paths.",
      loading: "Loading workspace paths...",
      row: ({ path, selected }) => `${selected ? ">" : " "} ${path}`,
      title: "Files",
    },
    slash: {
      title: "Commands",
      row: ({ name, selected, summary }) => `${selected ? ">" : " "} /${name}  ${summary}`,
    },
  },
};
