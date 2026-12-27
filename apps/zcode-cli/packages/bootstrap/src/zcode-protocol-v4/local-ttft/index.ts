// local TTFT 子域的显式入口；诊断阶段事实不参与命令准入或投影所有权。
export { LocalTtftRecorder } from "./recorder.js";
export { LocalTtftClockWatch } from "../local-ttft-clock.js";
export { observeLocalTtftCompaction } from "../local-ttft-compaction.js";
