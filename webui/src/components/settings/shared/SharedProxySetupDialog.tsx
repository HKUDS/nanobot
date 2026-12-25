import { useRef } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SettingsHint } from "./SettingsHint";
import { SharedProxyEditor } from "./SharedProxyEditor";
import { useEditor } from "./useEditor";

export function SharedProxySetupDialog({ onClose, onSave, busy }: {
  busy: boolean;
  onClose: () => void;
  onSave: (address: string) => Promise<void>;
}) {
  const origin = useRef(document.activeElement?.closest("[data-proxy-control]") ?? null);
  const { t, input, field, content, invalid, save, alert, footer } = useEditor<HTMLInputElement>(
    { value: "", disabled: busy, onSave, saveUnchanged: true }, onClose, "shared-proxy-setup-error",
    (address, t) => address.trim() ? undefined : t("settings.network.addressRequired", "Enter a proxy address."),
  );
  return (
    <Dialog open onOpenChange={open => { if (!open && !field.disabled) onClose(); }}>
      <DialogContent className="max-w-sm" {...content} onCloseAutoFocus={event => {
        event.preventDefault();
        const row = origin.current;
        const target = row?.querySelector<HTMLElement>('[role="switch"]') ?? row?.querySelector<HTMLElement>("button:last-child");
        target?.focus();
      }}>
        <form className="space-y-4" onSubmit={event => { event.preventDefault(); void save(); }}>
          <DialogHeader>
            <DialogTitle className="text-base">
              <SettingsHint description={t("settings.runtimeConfig.fields.network_proxy.help")}>
                {t("settings.runtimeConfig.fields.network_proxy.label")}
              </SettingsHint>
            </DialogTitle>
            <DialogDescription>{t("settings.network.sharedProxyScope")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <SharedProxyEditor {...field} inputRef={input} addressProps={invalid} stackCredentials />
            {alert}
          </div>
          {footer(true)}
        </form>
      </DialogContent>
    </Dialog>
  );
}
