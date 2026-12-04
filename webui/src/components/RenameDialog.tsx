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

interface RenameDialogProps {
  open: boolean;
  title: string;
  dialogTitle: string;
  description: string;
  placeholder: string;
  onCancel: () => void;
  onConfirm: (title: string) => void;
}

export function RenameDialog({
  open,
  title,
  dialogTitle,
  description,
  placeholder,
  onCancel,
  onConfirm,
}: RenameDialogProps) {
  const { t } = useTranslation();
  const [value, setValue] = useState(title);

  const fieldId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [attempted, setAttempted] = useState(false);

  useEffect(() => {
    if (open) { setValue(title); setAttempted(false); }
  }, [open, title]);

  const trimmed = value.trim();

  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (!next) onCancel();
    }}>
      <DialogContent className="max-w-sm">
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!trimmed) { setAttempted(true); input.current?.focus(); return; }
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
            <Input id={fieldId} ref={input} aria-invalid={attempted && !trimmed}
              aria-describedby={attempted && !trimmed ? `${fieldId}-error` : undefined}
              value={value}
              onChange={(event) => setValue(event.target.value)}
              placeholder={placeholder}
              autoFocus
              maxLength={160}
            />
            {attempted && !trimmed && <p role="alert" id={`${fieldId}-error`} className="text-xs leading-5 text-destructive">{t("common.nameRequired", "Enter a name.")}</p>}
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
