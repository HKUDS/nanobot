import { useRef, useState, type FocusEvent } from "react";
import { m } from "motion/react";
import { Check } from "@/icons";
import { useTranslation } from "react-i18next";

import { ComboboxOption, useComboboxNavigation } from "@/components/ui/combobox";
import { Input } from "@/components/ui/input";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { useProviderModelCatalog } from "@/hooks/useProviderModelCatalog";
import { reasoningEffortValues } from "@/lib/provider-model-catalog";
import type { SettingsPayload } from "@/lib/types";

const NO_PROVIDER = {};
const DEFAULT_VALUE = ":default";

export function ReasoningEffortPicker({ token, provider, model, savedValues, value, onChange, onSelect }: {
  token: string;
  provider: SettingsPayload["providers"][number] | undefined;
  model: string;
  savedValues?: string[];
  value: string;
  onChange: (value: string) => void;
  onSelect?: () => void;
}) {
  const { t } = useTranslation();
  const motionAllowed = useMotionAllowed();
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const popoverContent = useRef<HTMLDivElement>(null);
  const session = useRef({ typing: false, restore: false }).current;
  const { payload } = useProviderModelCatalog({
    revision: provider ?? NO_PROVIDER,
    token,
    provider: provider?.name ?? "",
    enabled: open && !!model && !!provider?.configured && provider.model_catalog !== "unsupported",
  });
  const values = [DEFAULT_VALUE, ...reasoningEffortValues(payload, model, savedValues)];
  const selectedValue = value || DEFAULT_VALUE;
  const label = t("settings.models.reasoningEffort");
  function close(restore = true) {
    session.restore = restore;
    setOpen(false);
  }
  function leave(event: FocusEvent<HTMLElement>) {
    const fromInput = event.currentTarget === input.current;
    const next = event.relatedTarget ?? (fromInput ? document.activeElement : null);
    if (next && (popoverContent.current?.contains(next) || (!fromInput && next === input.current))) return;
    close(false);
  }
  const navigation = useComboboxNavigation({
    open, values, selectedValue, onClose: close,
    onSelect: selected => {
      onSelect?.();
      onChange(selected === DEFAULT_VALUE ? "" : selected);
      close();
    },
  });
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <div className="w-full">
          <Input
            ref={input}
            {...navigation.inputProps}
            aria-label={label}
            value={value}
            placeholder={t("settings.values.default")}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            onClick={() => { session.typing = false; setOpen(true); }}
            onChange={event => { session.typing = true; onChange(event.target.value); }}
            onBlur={leave}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              const arrow = event.key === "ArrowDown" || event.key === "ArrowUp";
              if (!open && !arrow && event.key !== "Enter") return;
              if (arrow || !open) session.typing = false;
              if (event.key === "Tab") return close(false);
              if (!open || (event.key === "Enter" && session.typing)) {
                event.preventDefault();
                return open ? close() : setOpen(true);
              }
              navigation.inputProps.onKeyDown(event);
            }}
            className="h-9 text-[13px]"
          />
        </div>
      </PopoverAnchor>
      <PopoverContent
        ref={popoverContent}
        side="top"
        align="end"
        className="w-[var(--radix-popover-trigger-width)] max-w-[calc(100vw-2rem)] p-1.5"
        onPointerDown={(event) => {
          if (event.pointerType === "mouse") event.preventDefault();
        }}
        onBlur={leave}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const active = document.activeElement;
          const owner = input.current?.closest('[role="dialog"]');
          if (session.restore && (active === document.body || active === input.current || active === owner)) {
            input.current?.focus({ preventScroll: true });
          }
          session.restore = false;
        }}
        onEscapeKeyDown={() => { session.restore = true; }}
        onInteractOutside={(event) => { if (event.target === input.current) event.preventDefault(); }}
      >
        <div {...navigation.listProps} aria-label={label}>
          {values.map((effort) => (
            <ComboboxOption key={effort} {...navigation.getOptionProps(effort)}
              className="flex items-center justify-between gap-2 px-3 py-2 text-[13px]">
              <span>{effort === DEFAULT_VALUE ? t("settings.values.default") : effort}</span>
              {effort === selectedValue ? (
                <m.span
                  initial={motionAllowed ? { scale: 0.45, opacity: 0 } : false}
                  animate={{ scale: 1, opacity: 1 }}
                  transition={MOTION_SPRINGS.bouncy}
                  className="inline-flex shrink-0"
                >
                  <Check className="h-4 w-4" aria-hidden />
                </m.span>
              ) : null}
            </ComboboxOption>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
