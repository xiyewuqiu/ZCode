/**
 * 创建/编辑项目弹窗的底部按钮区。
 *
 * 只做展示与回调转接：删除/取消/保存的可用性由 `ProjectEditor` 计算后传入，
 * 这里不判断设备、目录或保存状态，避免出现第二套门禁。
 */
import type { RefObject } from "react";
import type { VirtualProject } from "@/project-sidebar/contract.js";
import { Button } from "@/components/ui/button.js";
import { DialogFooter } from "@/components/ui/dialog.js";

export function ProjectEditorFooter({
  project,
  busy,
  created,
  fixedFolder,
  saveDisabled,
  saveButtonRef,
  msg,
  onDelete,
  onClose,
  onSave,
}: {
  project: VirtualProject | null;
  busy: boolean;
  created: VirtualProject | null;
  fixedFolder?: { path: string };
  /** 远程单 root / legacy 等保存门禁已在父组件算好。 */
  saveDisabled: boolean;
  saveButtonRef: RefObject<HTMLButtonElement | null>;
  msg(id: string): string;
  onDelete(): void;
  onClose(): void;
  onSave(): void;
}) {
  return (
    <DialogFooter className="flex-row flex-wrap items-center justify-end">
      {project ? (
        <Button
          variant="ghost"
          data-testid="virtual-project-editor-delete"
          disabled={busy || Boolean(created)}
          onClick={onDelete}
          className="mr-auto bg-destructive-surface text-destructive-surface-foreground hover:bg-destructive-surface hover:text-destructive-surface-foreground"
        >
          {msg("delete")}
        </Button>
      ) : null}
      <Button variant="ghost" onClick={onClose} disabled={busy && !fixedFolder}>
        {msg("cancel")}
      </Button>
      <Button
        ref={saveButtonRef}
        data-testid="virtual-project-save"
        onClick={onSave}
        disabled={saveDisabled}
      >
        {project ? msg("save") : msg("create")}
      </Button>
    </DialogFooter>
  );
}
