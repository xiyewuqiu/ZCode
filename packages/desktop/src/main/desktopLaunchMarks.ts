import type { LaunchMarks } from "@zcode/shared";

// T1 是本模块真正开始执行的时间，不把查询进程元数据的开销算到 T0 → T1。
const mainStart = Date.now();

function readCreationTime(): number {
  try {
    const at = process.getCreationTime?.();
    if (typeof at === "number" && Number.isFinite(at) && at > 0 && at <= mainStart) return at;
  } catch {
    // Electron 取不到系统进程时间时也不能阻断启动；与 API 缺失共用 T1 锚点。
  }
  return mainStart;
}

// 0 仅表示尚未收到 whenReady，不能用 T1 伪造 T2。Main 和各窗口只读同一代快照。
type MainMarks = Omit<LaunchMarks, "loadUrl">;
let marks: Readonly<MainMarks> = Object.freeze({ createdAt: readCreationTime(), mainStart, appReady: 0 });

export function markMainLaunchAppReady(): void {
  if (marks.appReady !== 0) return;
  marks = Object.freeze({ ...marks, appReady: Date.now() });
}

export function getMainProcessMarks(): Readonly<MainMarks> {
  return marks;
}

let initialWindow = true;

/** 仅供 loadWindow(index) 组装 query；进程记录器读取 T2 不能抢走首窗资格。 */
export function getMainLaunchPartialMarks(): Readonly<MainMarks & { initialWindow: boolean }> {
  // 后开窗口也是 navigate，不能让 Renderer 靠导航类型或耗时阈值猜冷暖。
  const windowMarks = Object.freeze({ ...marks, initialWindow });
  initialWindow = false;
  return windowMarks;
}
