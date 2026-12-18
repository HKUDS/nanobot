import { useEffect, useId, useRef, useState } from "react";
import { Check, X } from "@/icons";
import { useTranslation } from "react-i18next";

import { Input } from "@/components/ui/input";
import { AnimatedPresencePanel, ShakeBox } from "@/components/ui/motion-primitives";

interface SidebarTopicRenameProps {
  title: string;
  onSave: (title: string) => void;
  onClose: (reason: "save" | "cancel" | "outside") => void;
}

export function SidebarTopicRename({ title, onSave, onClose }: SidebarTopicRenameProps) {
  const { t } = useTranslation();
  const [value, setValue] = useState(title);
  const fieldId = useId();
  const [attempted, setAttempted] = useState(false);
  const [shakeCount, setShakeCount] = useState(0);
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const finishedRef = useRef(false);
  const latestRef = useRef({ value, title, onSave, onClose });
  latestRef.current = { value, title, onSave, onClose };

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const finishClose = (reason: "save" | "cancel" | "outside") => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    latestRef.current.onClose(reason);
  };

  const dismissOutside = () => {
    if (finishedRef.current) return;
    const { value: currentValue, title: currentTitle, onSave: saveTitle } = latestRef.current;
    const cleaned = currentValue.trim();
    if (!composingRef.current && cleaned && cleaned !== currentTitle.trim()) {
      finishedRef.current = true;
      saveTitle(cleaned);
      latestRef.current.onClose("outside");
      return;
    }
    finishClose("outside");
  };

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const form = formRef.current;
      if (!form || (event.target instanceof Node && form.contains(event.target))) return;
      dismissOutside();
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, []);

  const save = () => {
    if (finishedRef.current) return;
    const cleaned = value.trim();
    if (!cleaned) {
      setAttempted(true);
      setShakeCount((count) => count + 1);
      inputRef.current?.focus();
      return;
    }
    if (cleaned === title.trim()) { finishClose("cancel"); return; }
    finishedRef.current = true;
    onSave(cleaned);
    onClose("save");
  };

  const error = attempted && !value.trim() ? t("common.nameRequired", "Enter a name.") : null;

  return (
    <form
      ref={formRef}
      data-sidebar-topic-rename
      className="min-w-0 flex-1 py-0.5"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && formRef.current && !formRef.current.contains(next)) {
          dismissOutside();
        }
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
          finishClose("cancel");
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
          onClick={() => finishClose("cancel")}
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
