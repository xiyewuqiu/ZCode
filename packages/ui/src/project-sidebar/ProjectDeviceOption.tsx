import { LoaderCircle, Monitor, Server } from "lucide-react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  resolveRemoteConnectionPresentation,
  type RemoteConnectionStatus,
} from "@/lib/remoteConnectionPresentation.js";

/** 设备行：图标 + 名称 + 状态；状态颜色只取远程连接展示模型，在线只留圆点。 */
export function DeviceOption({ label, status }: { label: string; status?: string }) {
  const { intl } = useZCodeIntl();
  const presentation = status
    ? resolveRemoteConnectionPresentation({ state: status as RemoteConnectionStatus })
    : undefined;
  const Icon = status ? Server : Monitor;
  return (
    <span className="flex w-full min-w-0 items-center gap-2">
      <Icon className="size-4 text-foreground-subtle" />
      <span className="min-w-0 truncate">{label}</span>
      {presentation ? (
        <span
          data-testid="virtual-project-device-status"
          data-status={status}
          className="ml-auto flex shrink-0 items-center gap-1.5 text-ui-sm text-foreground-subtle"
        >
          {presentation.icon === "spinner" ? (
            <LoaderCircle className={`size-3 animate-spin ${presentation.foreground}`} />
          ) : (
            <span className={`size-2 rounded-full ${presentation.dot}`} />
          )}
          <span className={status === "online" ? "sr-only" : undefined}>
            {intl.formatMessage({ id: `project.deviceStatus.${status}` })}
          </span>
        </span>
      ) : null}
    </span>
  );
}
