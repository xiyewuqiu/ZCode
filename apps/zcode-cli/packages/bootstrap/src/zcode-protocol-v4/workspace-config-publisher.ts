// workspace-config 与 sessions-index 共享订阅和补缺规则；配置变化按整键最新态发布。
import {
  workspaceConfigTopic,
  type WorkspaceConfigDelta,
  type WorkspaceConfigSnapshot,
  type WorkspaceConfigState,
  type WorkspaceConfigTopicFrame,
} from "@zcode/shared/zcode-protocol-v4";
import { StateTopicPublisher, type StateTopicSubscribeResult } from "./topic-frame-reservation.js";

export type WorkspaceConfigSubscribeResult = StateTopicSubscribeResult<WorkspaceConfigTopicFrame>;

const CONFIG_RETAINED_DELTAS = 32;

export class WorkspaceConfigPublisher extends StateTopicPublisher<WorkspaceConfigSnapshot, WorkspaceConfigDelta> {
  private state: WorkspaceConfigState = { configOptions: [], slashCommands: [] };

  constructor(workspaceId: string, logEpoch: string, now: () => number = Date.now) {
    super(workspaceId, logEpoch, now, workspaceConfigTopic(workspaceId), "wcs", CONFIG_RETAINED_DELTAS);
  }

  getState(): WorkspaceConfigState {
    return structuredClone(this.state);
  }

  protected conflate(deltas: WorkspaceConfigDelta[]): WorkspaceConfigDelta[] {
    return deltas.slice(-1);
  }

  protected snapshot(): WorkspaceConfigSnapshot {
    return {
      protocolVersion: 1,
      workspaceId: this.workspaceId,
      logEpoch: this.logEpoch,
      config: this.state,
    };
  }

  /** 配置目录体量小、变更低频，深比较直接用稳定序列化（构建器输出字段顺序稳定）。 */
  publish(state: WorkspaceConfigState): boolean {
    this.ensureActive();
    if (JSON.stringify(this.state) === JSON.stringify(state)) return false;
    // 宿主可复用原配置对象；只在发布边界取一次副本，让历史记录与在途批次共享稳定值。
    const config = structuredClone(state);
    this.record([{ op: "config.updated", config }]);
    this.state = config;
    return true;
  }
}
