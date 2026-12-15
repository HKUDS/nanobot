import { useEffect, useId, useRef, useState } from "react";
import { Check, X } from "@/icons";
import { useTranslation } from "react-i18next";

import { Input } from "@/components/ui/input";
import { AnimatedPresencePanel, ShakeBox } from "@/components/ui/motion-primitives";

interface SidebarTopicRenameProps {
  title: string;
  onSave: (title: string) => void;
  onClose: (reason: "save" | "cancel") => void;
}

export function SidebarTopicRename({ title, onSave, onClose }: SidebarTopicRenameProps) {
  const { t } = useTranslation();
  const [value, setValue] = useState(title);
  const fieldId = useId();
  const [attempted, setAttempted] = useState(false);
  const [shakeCount, setShakeCount] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const save = () => {
    const cleaned = value.trim();
    if (!cleaned) {
      setAttempted(true);
      setShakeCount((count) => count + 1);
      inputRef.current?.focus();
      return;
    }
    if (cleaned === title.trim()) { onClose("cancel"); return; }
    onSave(cleaned);
    onClose("save");
  };

  const error = attempted && !value.trim() ? t("common.nameRequired", "Enter a name.") : null;

  return (
    <form
      data-sidebar-topic-rename
      className="min-w-0 flex-1 py-0.5"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        const composing = composingRef.current
          || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
        if (event.key === "Enter" && event.target === inputRef.current) {
          event.preventDefault();
          if (!composing) void save();
        } else if (event.key === "Escape" && !composing) {
          event.preventDefault();
          onClose("cancel");
        }
      }}
    >
      <label htmlFor={fieldId} className="sr-only">{t("chat.renamePlaceholder")}</label>
      <ShakeBox trigger={shakeCount} className="flex min-w-0 items-center gap-0.5">
        <Input
          ref={inputRef}
          className="h-7 min-w-0 flex-1 rounded-md border-sidebar-border bg-sidebar px-1.5 py-0 text-[13px]"
          id={fieldId}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? `${fieldId}-error` : undefined}
          placeholder={t("chat.renamePlaceholder")}
          value={value}
          maxLength={160}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={() => { composingRef.current = false; }}
          onChange={(event) => setValue(event.target.value)}
        />
        <button
          type="submit"
          aria-label={t("chat.renameSave")}
          className="touch-target inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-sidebar-foreground disabled:opacity-40"
        >
          <Check className="h-3.5 w-3.5" aria-hidden />
        </button>
        <button
          type="button"
          aria-label={t("common.cancel")}
          onClick={() => onClose("cancel")}
          className="touch-target inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-sidebar-muted-foreground disabled:opacity-40"
        >
          <X className="h-3.5 w-3.5" aria-hidden />
        </button>
      </ShakeBox>
      <AnimatedPresencePanel open={Boolean(error)}>
        {error ? <p id={`${fieldId}-error`} role="alert" className="mt-1 px-1.5 py-0.5 text-[11px] leading-4 text-destructive shadow-sm">{error}</p> : null}
      </AnimatedPresencePanel>
    </form>
  );
}
