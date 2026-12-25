// ============================================================
// 窄文件冲突告警的公开入口（docs/specs/desktop-agent-evolution.md §6.2）
// ============================================================
// 跨模块只能经这份 contract 访问 file-touch（architecture-policy.yaml 的 cli-file-touch）。
// 实现（索引、合并窗口、文案）都在 ./index.ts。

export {
  existingFileTouchIndex,
  FileTouchIndex,
  formatFileConflictNotice,
  intersectRanges,
  noteFileTouchConflicts,
  registerFileTouchSession,
  type FileTouchConflict,
  type FileTouchLineRange,
  type FileTouchMutation,
  type FileTouchTarget,
} from "./index.js";
