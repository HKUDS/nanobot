import { useId, useRef } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SettingsHint } from "./SettingsHint";
import { SharedProxyEditor } from "./SharedProxyEditor";
import { useEditor } from "./useEditor";

export function SharedProxySetupDialog({ onClose, onSave, busy }: {
  busy: boolean;
  onClose: () => void;
  onSave: (address: string) => Promise<void>;
}) {
  const addressId = useId();
  const origin = useRef(document.activeElement?.closest("[data-proxy-control]") ?? null);
  const { t, input, field, content, invalid, save, alert, footer, requestClose, confirmation } = useEditor<HTMLInputElement>(
    { value: "", disabled: busy, onSave, saveUnchanged: true }, onClose, "shared-proxy-setup-error",
    (address, t) => address.trim() ? undefined : t("settings.network.addressRequired", "Enter a proxy address."),
  );
  return <>
    <Dialog open onOpenChange={open => { if (!open && !field.disabled) requestClose(); }}>
      <DialogContent className="max-w-[26rem] grid-cols-1 p-5 sm:p-6" {...content} onCloseAutoFocus={event => {
        event.preventDefault();
        const row = origin.current;
        const target = row?.querySelector<HTMLElement>('[role="switch"]') ?? row?.querySelector<HTMLElement>("button:last-child");
        target?.focus();
      }}>
        <form className="space-y-4" onSubmit={event => { event.preventDefault(); void save(); }}>
          <DialogHeader>
            <DialogTitle className="text-base tracking-tight">
              <label htmlFor={addressId}>{t("settings.runtimeConfig.fields.network_proxy.label")}</label>
            </DialogTitle>
          </DialogHeader>
          <SharedProxyEditor {...field} inputRef={input} addressProps={{ ...invalid, id: addressId }}>
            {alert}
            <DialogDescription className="px-1 text-ui">
              <SettingsHint description={t("settings.runtimeConfig.fields.network_proxy.help")}>
                {t("settings.network.sharedProxyScope")}
              </SettingsHint>
            </DialogDescription>
          </SharedProxyEditor>
          {footer(true)}
        </form>
      </DialogContent>
    </Dialog>
    {confirmation}
  </>;
}
