// cli-file-touch 的公开入口；执行器、工作区绑定和磁盘信号都在模块内部处理。
export {
  FileTouchIndex,
  formatFileConflictNotice,
  intersectRanges,
  type FileTouchConflict,
  type FileTouchIndexOptions,
  type FileTouchLineRange,
  type FileTouchMutation,
  type FileTouchTarget,
} from "./index.js";
export type { FileTouchWorkspace } from "./exchange.js";
export {
  existingFileTouchIndex,
  noteFileTouchConflicts,
  registerFileTouchSession,
  registerRuntimeFileTouchSession,
} from "./runtime.js";
