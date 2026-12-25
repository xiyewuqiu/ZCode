/**
 * 删除工作区索引的二次确认（冻结选中 + 输入确认词）。
 *
 * 复用项目删除对话框的交互模式：删除索引是重建代价很高的破坏性动作，
 * 不能用一次点击完成。对话框本身不持有目标状态，由页面在打开时冻结行信息。
 */
import { useEffect, useState } from "react";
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
import type { IndexWorkspaceTarget } from "./useIndexOverview.js";

export function IndexDeleteDialog({
  target,
  pending,
  onCancel,
  onConfirm,
}: {
  target: IndexWorkspaceTarget | null;
  pending?: boolean;
  onCancel(): void;
  onConfirm(target: IndexWorkspaceTarget): void;
}) {
  const { intl } = useZCodeIntl();
  const [word, setWord] = useState("");
  const confirmWord = intl.formatMessage({ id: "settings.contextEngine.index.deleteWord" });

  // 每次打开都清空确认词：上一次输入不能替这次删除做担保。
  useEffect(() => {
    setWord("");
  }, [target?.path]);

  return (
    <AlertDialog open={target !== null} onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogContent data-testid={TID_SETTINGS_INDEX_DELETE_DIALOG}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {intl.formatMessage({ id: "settings.contextEngine.index.deleteTitle" })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {intl.formatMessage(
              { id: "settings.contextEngine.index.deleteDescription" },
              { workspace: target?.label ?? "" },
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="flex flex-col gap-3 text-ui-sm text-foreground-subtle">
          <span className="truncate font-mono text-ui-xs" title={target?.path}>
            {target?.path}
          </span>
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
              className="font-mono"
              autoComplete="off"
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
            disabled={!target || pending || word.trim() !== confirmWord}
            onClick={() => target && onConfirm(target)}
          >
            {intl.formatMessage({ id: "settings.contextEngine.index.deleteConfirm" })}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
