// ============================================================
// Workflow draft path - 「这个写入目标落在草稿目录里吗」的纯判定
// ============================================================
//
// 单独成模块有两个理由：工具 handler 只需要一个布尔值，不需要知道路径怎么比；
// 而这条判定要能脱离工具被逐例测到（含 Windows 语义）。
// 全程不碰文件系统：不 realpath、不 stat。判定必须是纯函数——同一份输入在任何机器上
// 给出同一个答案，且不会因为一次磁盘读失败而给出错误答案。

import nodePath from "node:path";

import { WORKFLOW_DRAFTS_DIR } from "@zcode/contracts";

/**
 * 判定所需的 `node:path` 子集。做成参数是为了在测试里注入 `path.win32` / `path.posix`：
 * 盘符、反斜杠和大小写这些 Windows 语义，只有用 win32 实现跑一遍才算验过。
 */
export interface WorkflowDraftPathModule {
  isAbsolute: (path: string) => boolean;
  relative: (from: string, to: string) => string;
  resolve: (...paths: string[]) => string;
}

export interface WorkflowDraftPathInput {
  /** 工具输入里的写入目标，相对路径按 workingDirectory 解析，绝对路径原样保留。 */
  filePath: string;
  /** 会话工作目录；缺席（空串）即不成立，见下。 */
  workingDirectory: string;
  /** 平台 path 实现，默认取当前平台的 `node:path`。 */
  pathModule?: WorkflowDraftPathModule;
}

/** `filePath` 是否落在 `<workingDirectory>/.zcode/workflow-drafts/` 之内。 */
export function isWorkflowDraftPath(input: WorkflowDraftPathInput): boolean {
  const path = input.pathModule ?? nodePath;
  // 没有工作目录就没有"哪个项目的草稿目录"可言，宁可不放行：免确认的前提是目标可被定位。
  if (input.workingDirectory.length === 0 || input.filePath.length === 0) return false;

  const draftsDir = path.resolve(input.workingDirectory, WORKFLOW_DRAFTS_DIR);
  const resolved = path.resolve(input.workingDirectory, input.filePath);
  const relativePath = path.relative(draftsDir, resolved);

  // 三个条件缺一不可：非空排除「目标就是目录本身」，非绝对排除跨盘符（Windows 上
  // `relative("C:\\a", "D:\\b")` 返回的是绝对路径而不是 `..`），不以 `..` 开头排除穿越。
  // 只看路径字符串，不看文件系统：`.zcode/workflow-drafts-other/x.ts` 因此不会因为前缀
  // 相同被误判为目录内——`relative` 给出的是 `../workflow-drafts-other/x.ts`。
  return (
    relativePath.length > 0 && !path.isAbsolute(relativePath) && !relativePath.startsWith("..")
  );
}
