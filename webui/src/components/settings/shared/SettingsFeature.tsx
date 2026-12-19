import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "@/icons";
import { useTranslation } from "react-i18next";
import { ToggleButton } from "@/components/ui/toggle-button";
import { SettingsGroup, SettingsRow } from "@/components/settings/shared/SettingsControls";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";

export function SettingsAdvancedOptions({
  children, initialOpen = false, openSignal,
}: {
  children: ReactNode;
  initialOpen?: boolean;
  openSignal?: number;
}) {
  const { t } = useTranslation();
  return (
    <Disclosure
      initialOpen={initialOpen}
      openSignal={openSignal}
      summaryClassName="settings-list-inset flex min-h-12 cursor-pointer items-center justify-between gap-4 rounded-xl text-[13px] leading-5 text-muted-foreground settings-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      summary={<>
        {t("settings.runtimeConfig.advancedOptions")}
        <ChevronDown aria-hidden className="h-3.5 w-3.5 shrink-0 transition-transform duration-200 group-data-[state=open]/disclosure:rotate-180 motion-reduce:transition-none" />
      </>}
    >
      <div className="space-y-1">{children}</div>
    </Disclosure>
  );
}

export function SettingsFeature({
  title, enabled, onChange, disabled, initialOpen = false, openSignal, targetId, error, children, onClose,
}: {
  title: string;
  enabled: boolean;
  onChange: (enabled: boolean) => void;
  disabled?: boolean;
  initialOpen?: boolean;
  openSignal?: number;
  targetId?: string;
  error?: string;
  children?: ReactNode;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(initialOpen && enabled);
  const section = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const configureButton = useRef<HTMLButtonElement | null>(null);
  const handledSignal = useRef<number | undefined>(undefined);
  const changeOpen = (next: boolean) => {
    if (next) opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOpen(next);
  };
  useEffect(() => {
    if (initialOpen && enabled) {
      setOpen(true);
      section.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [initialOpen, enabled]);
  useEffect(() => {
    if (openSignal && openSignal !== handledSignal.current && children) {
      handledSignal.current = openSignal;
      opener.current = null;
      setOpen(true);
    }
  }, [openSignal, children]);
  return (
    <section ref={section} aria-label={title}>
      <Dialog open={Boolean(children) && open} onOpenChange={(next) => {
        changeOpen(next);
        if (!next) onClose?.();
      }}>
      <SettingsGroup>
        <SettingsRow targetId={targetId} title={children ? (
          <DialogTrigger asChild>
          <button type="button"
            className="flex min-h-9 w-full items-center rounded-lg text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            {title}
          </button>
          </DialogTrigger>
        ) : title}>
          {children ? <DialogTrigger asChild>
            <button ref={configureButton} type="button"
              className="mr-3 shrink-0 rounded-lg px-2 py-1 text-[13px] leading-5 text-muted-foreground settings-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              {t("settings.configure")}
            </button>
          </DialogTrigger> : null}
          <ToggleButton checked={enabled} disabled={disabled} ariaLabel={title} label={title}
            onChange={(next) => { changeOpen(next); onChange(next); }} />
        </SettingsRow>
      </SettingsGroup>
      {children ? <DialogContent aria-describedby={undefined} onCloseAutoFocus={(event) => {
        const fallback = opener.current?.isConnected && !opener.current.matches(":disabled")
          ? opener.current
          : configureButton.current;
        if (fallback?.isConnected && !fallback.matches(":disabled")) {
          fallback.focus({ preventScroll: true });
          // Saving on close can disable the switch that opened this dialog.
          // Let Radix restore its Configure trigger if the opener cannot focus.
          if (document.activeElement === fallback) event.preventDefault();
        }
      }} className="settings-grid max-h-[85dvh] w-[min(calc(100vw-2rem),40rem)] max-w-none overflow-y-auto p-0">
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <div className="pb-4 pt-11">{children}</div>
      </DialogContent> : null}
      </Dialog>
      {error && !open ? <p role="alert" className="settings-list-inset pt-2 text-[13px] leading-5 text-destructive">{error}</p> : null}
    </section>
  );
}
