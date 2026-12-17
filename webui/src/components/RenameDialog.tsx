import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { AnimatedPresencePanel, ShakeBox } from "@/components/ui/motion-primitives";

interface RenameDialogProps {
  open: boolean;
  title: string;
  dialogTitle: string;
  description: string;
  placeholder: string;
  allowEmpty?: boolean;
  onCancel: () => void;
  onConfirm: (title: string) => void;
}

function findMenuTriggerFor(element: HTMLElement | null): HTMLElement | null {
  const menu = element?.closest<HTMLElement>('[role="menu"]');
  if (!menu?.id) return null;
  for (const candidate of document.querySelectorAll<HTMLElement>("[aria-controls]")) {
    if (candidate.getAttribute("aria-controls") === menu.id) return candidate;
  }
  return null;
}

export function RenameDialog({
  open,
  title,
  dialogTitle,
  description,
  placeholder,
  allowEmpty = false,
  onCancel,
  onConfirm,
}: RenameDialogProps) {
  const { t } = useTranslation();
  const [value, setValue] = useState(title);

  const fieldId = useId();
  const input = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [shakeCount, setShakeCount] = useState(0);

  useEffect(() => {
    if (open) { setValue(title); setAttempted(false); setShakeCount(0); }
  }, [open, title]);

  const trimmed = value.trim();
  const error = !allowEmpty && attempted && !trimmed ? t("common.nameRequired", "Enter a name.") : null;

  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (!next) onCancel();
    }}>
      <DialogContent
        className="max-w-sm"
        onEscapeKeyDown={(event) => {
          if (event.isComposing) event.preventDefault();
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          returnFocus.current = findMenuTriggerFor(active) ?? active;
          input.current?.focus({ preventScroll: true });
          input.current?.select();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const target = returnFocus.current;
          returnFocus.current = null;
          if (target?.isConnected) target.focus({ preventScroll: true });
        }}
      >
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!trimmed && !allowEmpty) {
              setAttempted(true);
              setShakeCount((count) => count + 1);
              input.current?.focus();
              return;
            }
            if (trimmed === title.trim()) { onCancel(); return; }
            onConfirm(trimmed);
          }}
        >
          <DialogHeader className="text-left">
            <DialogTitle>{dialogTitle}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <label htmlFor={fieldId} className="block text-xs font-medium text-foreground">{placeholder}</label>
            <ShakeBox trigger={shakeCount}>
              <Input id={fieldId} ref={input} aria-invalid={Boolean(error)}
                aria-describedby={error ? `${fieldId}-error` : undefined}
                value={value}
                onChange={(event) => setValue(event.target.value)}
                placeholder={placeholder}
                autoFocus
                maxLength={160}
              />
            </ShakeBox>
            <AnimatedPresencePanel open={Boolean(error)}>
              {error ? <p role="alert" id={`${fieldId}-error`} className="text-xs leading-5 text-destructive">{error}</p> : null}
            </AnimatedPresencePanel>
          </div>
          <DialogFooter>
            <Button
              className="min-w-20"
              type="button"
              variant="outline"
              onClick={onCancel}
            >
              {t("common.cancel")}
            </Button>
            <Button className="min-w-20" type="submit">
              {t("chat.renameSave")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
