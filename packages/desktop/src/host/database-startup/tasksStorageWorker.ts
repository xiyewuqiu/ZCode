import { parentPort, workerData } from "node:worker_threads";
import { prepareTasksStorage, tasksStorageFailureFrame } from "./tasksStoragePreparation.js";

// Electron 44 的 Worker 里，postMessage 后立即 close() 并退出会丢掉这一批帧
// （真机实测：worker 已跑完 ready/done，宿主却一帧都没收到，最终报 transport_closed）。
// 关闭端口前先让消息队列 flush，宿主的 done 结算不再依赖这次 flush 的时机。
const MESSAGE_FLUSH_DELAY_MS = 50;

try {
  await prepareTasksStorage(workerData, (phase, migration) =>
    parentPort?.postMessage({ type: "progress", phase, migration }),
  );
  parentPort?.postMessage({ type: "done" });
} catch (error) {
  parentPort?.postMessage(tasksStorageFailureFrame(error));
} finally {
  await new Promise<void>((resolve) => setTimeout(resolve, MESSAGE_FLUSH_DELAY_MS));
  parentPort?.close();
}
