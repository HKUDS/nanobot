import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

import { useRenameField } from "@/components/SidebarTopicRename";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

interface RenameDialogProps {
  open: boolean;
  title: string;
  dialogTitle: string;
  description: string;
  placeholder: string;
  allowEmpty?: boolean;
  returnFocusTo?: HTMLElement | null;
  onCancel: () => void;
  onConfirm: (title: string) => void;
}

function focusTarget(input: HTMLInputElement | null) {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return null;
  const menu = active.closest('[role="menu"]')?.id;
  if (menu) {
    for (const trigger of document.querySelectorAll<HTMLElement>("[aria-controls]")) {
      if (trigger.getAttribute("aria-controls") === menu) return trigger;
    }
  }
  return active === document.body || active === input ? null : active;
}

export function RenameDialog({ open, title, dialogTitle, description, placeholder, allowEmpty,
  returnFocusTo, onCancel, onConfirm }: RenameDialogProps) {
  const { t } = useTranslation();
  const { input, trimmed, changed, validate, field } = useRenameField(title, placeholder, open, allowEmpty);
  const returnFocus = useRef<HTMLElement | null>(null);
  const frame = useRef<number | null>(null);
  const isOpen = useRef(open);
  isOpen.current = open;

  useEffect(() => {
    if (open && returnFocusTo) returnFocus.current = returnFocusTo;
  }, [open, returnFocusTo]);
  function cancelFrame() {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }
  useEffect(() => cancelFrame, [open]);

  function selectTitle(retry = false) {
    const node = input.current;
    if (!isOpen.current || !node) return;
    // The closing menu can reclaim focus. Don't overwrite edits or a new selection.
    if (retry && (node.value !== title || (document.activeElement === node &&
      (!node.value || node.selectionStart !== node.selectionEnd)))) return;
    node.focus({ preventScroll: true });
    node.select();
  }

  return <Dialog open={open} onOpenChange={next => { if (!next) onCancel(); }}>
    <DialogContent className="max-w-sm"
      onEscapeKeyDown={event => { if (event.isComposing) event.preventDefault(); }}
      onOpenAutoFocus={event => {
        event.preventDefault();
        returnFocus.current = returnFocusTo ?? focusTarget(input.current);
        selectTitle();
        cancelFrame();
        frame.current = requestAnimationFrame(() => {
          frame.current = null;
          selectTitle(true);
        });
      }}
      onCloseAutoFocus={event => {
        event.preventDefault();
        const target = returnFocus.current ?? returnFocusTo;
        returnFocus.current = null;
        if (target?.isConnected) target.focus({ preventScroll: true });
      }}>
      <form className="grid gap-4" onSubmit={event => {
        event.preventDefault();
        if (!validate()) return;
        if (changed) onConfirm(trimmed);
        else onCancel();
      }}>
        <DialogHeader className="text-left">
          <DialogTitle>{dialogTitle}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">{field()}</div>
        <DialogFooter>
          <Button className="min-w-20" type="button" variant="outline" onClick={onCancel}>{t("common.cancel")}</Button>
          <Button className="min-w-20" type="submit">{t("chat.renameSave")}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
