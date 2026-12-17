import { useRef, useState } from "react";
import { motion } from "motion/react";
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
  const typing = useRef(false);
  const restoreFocus = useRef(false);
  const { payload } = useProviderModelCatalog({
    revision: provider ?? NO_PROVIDER,
    token,
    provider: provider?.name ?? "",
    enabled: open && !!model && !!provider?.configured && provider.model_catalog !== "unsupported",
  });
  const values = [DEFAULT_VALUE, ...reasoningEffortValues(payload, model, savedValues)];
  const close = () => { restoreFocus.current = true; setOpen(false); };
  const navigation = useComboboxNavigation({
    open,
    values,
    selectedValue: value || DEFAULT_VALUE,
    onSelect: (selected) => { onSelect?.(); onChange(selected === DEFAULT_VALUE ? "" : selected); close(); },
    onClose: close,
  });
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <div className="w-full">
          <Input
            ref={input}
            {...navigation.inputProps}
            aria-label={t("settings.models.reasoningEffort")}
            value={value}
            placeholder={t("settings.values.default")}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            onClick={() => { typing.current = false; setOpen(true); }}
            onChange={(event) => { typing.current = true; onChange(event.target.value); }}
            onBlur={(event) => {
              const next = (event.relatedTarget as Node | null)
                ?? (document.activeElement && document.activeElement !== input.current ? document.activeElement : null);
              if (next && popoverContent.current?.contains(next)) return;
              restoreFocus.current = false;
              setOpen(false);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (open && event.key === "Tab") {
                restoreFocus.current = false;
                setOpen(false);
                return;
              }
              if (!open && ["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) {
                event.preventDefault();
                typing.current = false;
                setOpen(true);
                return;
              }
              if (!open) return;
              if (event.key === "Enter" && typing.current) {
                event.preventDefault();
                close();
                return;
              }
              if (["ArrowDown", "ArrowUp"].includes(event.key)) typing.current = false;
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
        onBlur={(event) => {
          const next = event.relatedTarget as Node | null;
          if (next && (popoverContent.current?.contains(next) || next === input.current)) return;
          restoreFocus.current = false;
          setOpen(false);
        }}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const active = document.activeElement;
          const owner = input.current?.closest('[role="dialog"]');
          if (restoreFocus.current && (active === document.body || active === input.current || active === owner)) {
            input.current?.focus({ preventScroll: true });
          }
          restoreFocus.current = false;
        }}
        onEscapeKeyDown={() => { restoreFocus.current = true; }}
        onInteractOutside={(event) => { if (event.target === input.current) event.preventDefault(); }}
      >
        <div {...navigation.listProps} aria-label={t("settings.models.reasoningEffort")}>
          {values.map((effort) => (
            <ComboboxOption key={effort} {...navigation.getOptionProps(effort)}
              className="flex items-center justify-between gap-2 px-3 py-2 text-[13px]">
              <span>{effort === DEFAULT_VALUE ? t("settings.values.default") : effort}</span>
              {effort === (value || DEFAULT_VALUE) ? (
                <motion.span
                  initial={motionAllowed ? { scale: 0.45, opacity: 0 } : false}
                  animate={{ scale: 1, opacity: 1 }}
                  transition={MOTION_SPRINGS.bouncy}
                  className="inline-flex shrink-0"
                >
                  <Check className="h-4 w-4" aria-hidden />
                </motion.span>
              ) : null}
            </ComboboxOption>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
