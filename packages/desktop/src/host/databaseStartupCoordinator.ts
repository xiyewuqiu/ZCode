import { randomUUID } from "node:crypto";
import {
  classifyDatabaseStartupError,
  canRetryDatabaseStartup,
  databaseStartupErrorDetails,
  type DatabaseStartupState,
  type StartupDiskSummary,
} from "@zcode/shared";

type Report = (
  phase: DatabaseStartupState["phase"],
  databasePhase?: DatabaseStartupState["databasePhase"],
) => void;

export class DatabaseStartupCoordinator {
  private running = false;
  private started = false;
  private state: DatabaseStartupState;
  constructor(
    private readonly options: {
      startupId?: string;
      prepare: (report: Report) => Promise<void>;
      publish: (state: DatabaseStartupState) => void;
    },
  ) {
    const now = Date.now();
    this.state = {
      schemaVersion: 1,
      startupId: options.startupId ?? randomUUID(),
      attemptId: randomUUID(),
      sequence: 0,
      startedAt: now,
      updatedAt: now,
      phase: "starting",
      disk: [],
    };
  }
  get snapshot(): DatabaseStartupState {
    return structuredClone(this.state);
  }
  publish(): void {
    try {
      this.options.publish(this.snapshot);
    } catch {
      /* 通知故障不能改变数据库执行结果。 */
    }
  }
  updateDisk(disk: StartupDiskSummary[]): void {
    this.state = { ...this.state, disk, sequence: this.state.sequence + 1, updatedAt: Date.now() };
    this.publish();
  }
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.run();
  }
  async retry(attemptId: string): Promise<void> {
    if (this.running || !canRetryDatabaseStartup(this.state) || attemptId !== this.state.attemptId)
      return;
    this.state = {
      ...this.state,
      attemptId: randomUUID(),
      startedAt: Date.now(),
      phase: "starting",
      errorCode: undefined,
      sqliteCode: undefined,
      systemCode: undefined,
      failedPhase: undefined,
      databasePhase: undefined,
      disk: [],
    };
    await this.run();
  }
  private async run(): Promise<void> {
    this.running = true;
    const report: Report = (phase, databasePhase) => {
      this.state = {
        ...this.state,
        phase,
        databasePhase,
        sequence: this.state.sequence + 1,
        updatedAt: Date.now(),
      };
      this.publish();
    };
    report("starting");
    try {
      await this.options.prepare(report);
      report("ready");
    } catch (error) {
      this.state = {
        ...this.state,
        failedPhase: this.state.phase,
        errorCode: classifyDatabaseStartupError(error),
        ...databaseStartupErrorDetails(error),
      };
      report("failed");
    } finally {
      this.running = false;
    }
  }
}
