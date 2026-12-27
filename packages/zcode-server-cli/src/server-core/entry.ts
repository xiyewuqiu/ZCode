import { runServerCore } from "./core.js";

const FATAL_MESSAGE_LIMIT = 500;

function reportStartupFailure(error: unknown): void {
  // 与 core.ts 的 shutdown 路径同理——启动失败往往发生在服务已部分初始化
  // 之后（SQLite、interval 等仍持有事件循环 handle），仅设置 exitCode 会让进程
  // 挂着不退出；Supervisor 收不到 exit 事件就不会走崩溃退避，状态永久卡在 starting。
  // fatal 消息发出（或无 IPC 通道）后必须显式退出。
  const exit = (): void => process.exit(1);
  if (typeof process.send !== "function" || process.connected === false) {
    exit();
    return;
  }
  try {
    process.send(
      // 消息 schema 上限为 500；超长错误不能整条丢失，导致 Supervisor 只看到退出码。
      { type: "fatal", message: (error instanceof Error ? error.message : String(error)).slice(0, FATAL_MESSAGE_LIMIT) },
      exit,
    );
  } catch {
    // 父进程可能在启动失败的同时断开 IPC，不能等待一个永远不会到达的 fatal callback。
    exit();
  }
}

const generation = Number(process.argv[2] ?? 0);
void runServerCore(generation).catch(reportStartupFailure);
