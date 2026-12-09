import { parentPort, workerData } from "node:worker_threads";
import { prepareTasksStorage, tasksStorageFailureFrame } from "./tasksStoragePreparation.js";

try {
  await prepareTasksStorage(workerData, (phase, migration) =>
    parentPort?.postMessage({ type: "progress", phase, migration }),
  );
  parentPort?.postMessage({ type: "done" });
} catch (error) {
  parentPort?.postMessage(tasksStorageFailureFrame(error));
} finally {
  parentPort?.close();
}
