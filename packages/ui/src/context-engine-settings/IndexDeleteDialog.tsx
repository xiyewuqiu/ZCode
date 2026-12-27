/**
 * 删除工作区索引的二次确认（冻结选中 + 输入确认词）。
 *
 * 复用项目删除对话框的交互模式：删除索引是重建代价很高的破坏性动作，
 * 不能用一次点击完成。对话框本身不持有目标状态，由页面在打开时冻结行信息。
 */
import { useState } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  TID_SETTINGS_INDEX_DELETE_CONFIRM,
  TID_SETTINGS_INDEX_DELETE_DIALOG,
  TID_SETTINGS_INDEX_DELETE_WORD,
} from "@zcode/shared/test-ids";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { IndexWorkspaceTarget } from "./indexWorkspaceRouting.js";

export function IndexDeleteDialog({
  target,
  confirmDisabled,
  onCancel,
  onConfirm,
}: {
  target: IndexWorkspaceTarget;
  confirmDisabled: boolean;
  onCancel(): void;
  onConfirm(target: IndexWorkspaceTarget): void;
}) {
  const { intl } = useZCodeIntl();
  const [word, setWord] = useState("");
  // 语言可跨窗口切换，不能让已输入的错误词因翻译更新突然通过。提示和校验都用本次打开时的词。
  const [confirmWord] = useState(() =>
    intl.formatMessage({ id: "settings.contextEngine.index.deleteWord" }),
  );
  // 没有设备别名的远端也不是本机；设备和路径都取自已冻结的目标，不跟随活动页签。
  const hostLabel = target.hostLabel ?? intl.formatMessage({
    id: target.hostKey === "local" ? "settings.scope.localDevice" : "settings.machine.unknownRemote",
  });
  const canConfirm = !confirmDisabled && word.trim() === confirmWord;
  return (
    <AlertDialog open onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogContent
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
        data-testid={TID_SETTINGS_INDEX_DELETE_DIALOG}
        data-workspace-key={target.workspaceKey}
        data-host-key={target.hostKey}
        data-workspace-path={target.path}
      >
        <AlertDialogHeader className="min-w-0">
          <AlertDialogTitle>
            {intl.formatMessage({ id: "settings.contextEngine.index.deleteTitle" })}
          </AlertDialogTitle>
          <AlertDialogDescription className="break-words">
            {intl.formatMessage(
              { id: "settings.contextEngine.index.deleteDescription" },
              { workspace: target.label },
            )}
            <span className="mt-3 block break-all text-foreground">{hostLabel}</span>
            <span className="block break-all font-mono text-ui-sm">{target.path}</span>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="flex flex-col gap-3 text-ui-sm text-foreground-subtle">
          <span>{intl.formatMessage({ id: "settings.contextEngine.index.deleteNote" })}</span>
          <label className="flex flex-col gap-1.5">
            <span>
              {intl.formatMessage(
                { id: "settings.contextEngine.index.deleteType" },
                { word: confirmWord },
              )}
            </span>
            <Input
              data-testid={TID_SETTINGS_INDEX_DELETE_WORD}
              size="lg"
              className="font-mono compact-web:text-mobile-input-safe"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={word}
              onChange={(event) => setWord(event.target.value)}
            />
          </label>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel size="lg">
            {intl.formatMessage({ id: "settings.contextEngine.index.deleteCancel" })}
          </AlertDialogCancel>
          <Button
            type="button"
            variant="destructive"
            size="lg"
            data-testid={TID_SETTINGS_INDEX_DELETE_CONFIRM}
            disabled={!canConfirm}
            onClick={() => canConfirm && onConfirm(target)}
          >
            {intl.formatMessage({ id: "settings.contextEngine.index.deleteConfirm" })}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
