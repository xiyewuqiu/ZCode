/**
 * Main realtime coordination public entry.
 *
 * `taskRealtimeBus/` is an implementation detail split by responsibility. Main
 * callers import this file so lease, routing and stream state have one exposed
 * construction path and no second bus can be assembled accidentally.
 */
export { TaskRealtimeBus } from "./taskRealtimeBus/index.js";
