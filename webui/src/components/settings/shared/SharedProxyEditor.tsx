import { useState, type ComponentProps, type Ref } from "react";
import { ChevronDown } from "@/icons";
import { useTranslation } from "react-i18next";

import type { ValueField } from "./SettingsControls";
import { Input } from "@/components/ui/input";
import { AnimatedPresencePanel } from "@/components/ui/motion-primitives";
import { changeProxyAddress, changeProxyAuthentication, isProxyUrlReference, splitProxyUrl } from "@/lib/proxy-url";
import { cn } from "@/lib/utils";

type AddressProps = Pick<ComponentProps<typeof Input>, "id" | "aria-describedby" | "aria-invalid">;

export function SharedProxyEditor({ value, onChange, disabled, inputRef, addressProps, stackCredentials }: ValueField & {
  disabled?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  addressProps?: AddressProps;
  stackCredentials?: boolean;
}) {
  const { t } = useTranslation();
  const parts = splitProxyUrl(value);
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const open = expanded ?? parts.userinfo !== null;
  const reference = isProxyUrlReference(parts.address);
  const inputClass = "h-10 rounded-control text-[13px]";
  const credentialsDisabled = disabled || !parts.address.trim() || reference;
  function changeCredential(key: "username" | "password", text: string) {
    setExpanded(true);
    const username = key === "username" ? text : parts.username;
    const password = key === "password" ? text : parts.password;
    onChange(changeProxyAuthentication(value, username, password));
  }
  return (
    <div data-shared-proxy-editor className="w-full space-y-3">
      <Input {...addressProps} ref={inputRef} aria-label={t("settings.runtimeConfig.fields.network_proxy.label")}
        type="text" value={parts.address} disabled={disabled} autoComplete="off" spellCheck={false}
        placeholder="http://127.0.0.1:7890" className={inputClass}
        onChange={(event) => onChange(changeProxyAddress(value, event.target.value))} />
      <button type="button" aria-expanded={open} onClick={() => setExpanded(!open)}
        className="flex w-full items-center justify-between gap-3 rounded-sm py-1 text-[13px] font-medium leading-5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {t("settings.network.authentication")}
        <ChevronDown aria-hidden className={cn("h-3.5 w-3.5 shrink-0 transition-transform duration-200 motion-reduce:transition-none", open && "rotate-180")} />
      </button>
      <AnimatedPresencePanel open={open}>
        {reference ? (
          <p className="px-1 text-[12px] leading-5 text-muted-foreground">{t("settings.network.proxyReferenceAuth")}</p>
        ) : (
          <div className={cn("grid gap-4", !stackCredentials && "sm:grid-cols-2")}>
            {(["username", "password"] as const).map(key => (
              <label key={key} className="block space-y-1">
                <span className="px-1 text-[13px] leading-5 text-muted-foreground">{t(`settings.network.${key}`)}</span>
                <Input value={parts[key]} disabled={credentialsDisabled} className={inputClass}
                  {...(key === "password" ? { type: "password", autoComplete: "new-password" }
                    : { type: "text", autoComplete: "off", spellCheck: false })}
                  onChange={event => changeCredential(key, event.target.value)} />
              </label>
            ))}
          </div>
        )}
      </AnimatedPresencePanel>
    </div>
  );
}
