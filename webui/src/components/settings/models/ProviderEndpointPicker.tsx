import { useTranslation } from "react-i18next";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { EndpointPresets } from "./providerForm";

type Endpoint = EndpointPresets["choices"][number];

export function ProviderEndpointPicker({ choices, selected, custom, onChange }: {
  choices: Endpoint[];
  selected?: Endpoint;
  custom: boolean;
  onChange: (apiBase: string) => void;
}) {
  const { t } = useTranslation();
  const regionName = (code: string) => code === "cn" ? t("settings.providers.mainlandChina")
    : code ? t(`settings.providers.${code}`) : "";
  const mainland = choices.find((choice) => choice.region === "cn");
  const global = choices.find((choice) => choice.region === "global");
  const pair = choices.length === 2 && mainland && global && !mainland.plan && !global.plan
    ? [mainland, global] : null;
  const segments = pair ?? (choices.length <= 3 && choices.every((choice) => !choice.region) ? choices : null);
  const title = pair ? t("settings.providers.apiKeyRegion") : t("settings.providers.apiEndpoint");
  const hasPlans = choices.some((choice) => choice.plan);
  const label = (choice: Endpoint) => [
    regionName(choice.region),
    choice.plan || (hasPlans && t("settings.providers.standardApi")),
  ].filter(Boolean).join(" – ");

  return (
    <div className="space-y-1.5">
      <span className="block px-3 text-[12px] font-medium text-muted-foreground">{title}</span>
      {segments ? (
        <SegmentedControl mode="radio" ariaLabel={title}
          className="w-full" itemClassName="min-h-8 flex-1 px-1 text-[13px]"
          value={selected?.api_base ?? ""}
          options={segments.map((choice) => ({ value: choice.api_base, label: label(choice) }))}
          onChange={onChange} />
      ) : (
        <Select value={selected?.api_base ?? ""} onValueChange={onChange}>
          <SelectTrigger aria-label={title} className="h-9 w-full rounded-full">
            <SelectValue placeholder={custom ? t("settings.providers.customUrl") : t("settings.providers.selectEndpoint")} />
          </SelectTrigger>
          <SelectContent>
            {choices.map((choice) => (
              <SelectItem key={choice.api_base} value={choice.api_base}>{label(choice)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {selected?.plan ? (
        <p className="px-3 text-[12px] text-muted-foreground">{t("settings.providers.planKeyHint")}</p>
      ) : null}
    </div>
  );
}
