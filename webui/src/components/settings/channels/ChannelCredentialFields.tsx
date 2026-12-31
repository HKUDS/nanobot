import { useTranslation } from "react-i18next";

import type { ChannelConfigField, ChannelFieldSection, ChannelSetupRequirement } from "@/channel-plugins/catalog";
import { CredentialForm, channelFieldInputId, type CredentialFormProps } from "./CredentialForm";

const primarySections: string[] = ["account", "credentials", "connection", "access", "behavior", "security"] satisfies ChannelFieldSection[];

type ChannelFieldGroupsProps = Omit<CredentialFormProps, "compact"> & {
  requirements: ChannelSetupRequirement[];
  sectionLabels?: Record<string, string>;
};

export function ChannelFieldGroups({ fields, requirements, sectionLabels, ...formProps }: ChannelFieldGroupsProps) {
  const { t } = useTranslation();
  const labels = new Map(fields.map(field => [field.key, field.label]));
  const compositeRequirements = requirements.filter(({ alternatives }) => alternatives.length > 1);
  const groups = new Map<string, ChannelConfigField[]>();
  for (const field of fields) {
    const section = field.section ?? "credentials";
    if (!groups.has(section)) groups.set(section, []);
    groups.get(section)!.push(field);
  }
  // Follow the setup contract for required groups; keep Advanced in the standard order.
  const sections = requirements.length ? [...groups.keys()]
    : [...new Set([...primarySections, ...groups.keys()])].filter(section => groups.has(section));
  function sectionLabel(section: string) {
    if (sectionLabels?.[section]) return sectionLabels[section];
    const label = section.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ")
      .replace(/\b\w/g, letter => letter.toUpperCase());
    return section === "advanced" || primarySections.includes(section)
      ? t(`settings.channels.sections.${section}`, label) : label;
  }

  return (
    <div className="space-y-3">
      {compositeRequirements.map((requirement, index) => (
        <div
          key={index}
          className="rounded-control border border-border/60 bg-background/55 px-3 py-2.5"
        >
          <div className="text-[11px] font-semibold text-foreground">
            {t("settings.channels.chooseCredentialMethod", "Choose one credential method")}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
            {requirement.alternatives.map((alternative, alternativeIndex) => (
              <span key={alternative.join("|")} className="contents">
                {alternativeIndex ? <span aria-hidden>{t("settings.channels.or", "or")}</span> : null}
                <span className="rounded-full bg-muted px-2.5 py-0.5 text-foreground/85">
                  {alternative.map((key) => labels.get(key) ?? key.split(".").at(-1)).join(" + ")}
                </span>
              </span>
            ))}
          </div>
        </div>
      ))}
      {sections.map(section => (
        <fieldset key={section} className="min-w-0">
          <legend className={groups.size === 1 || (requirements.length && groups.get(section)!.length === 1)
            ? "sr-only" : "mb-1.5 text-ui-label text-muted-foreground"}>
            {sectionLabel(section)}
          </legend>
          <CredentialForm fields={groups.get(section)!} {...formProps} compact />
        </fieldset>
      ))}
    </div>
  );
}

export function channelRequirementErrors(
  fields: ChannelConfigField[],
  requirements: ChannelSetupRequirement[],
  values: Record<string, string>,
  configuredFields: Set<string>,
  clearedSecrets: Set<string>,
  message: string,
): Record<string, string> {
  const fieldByKey = new Map(fields.map((field) => [field.key, field]));
  const missing = (key: string) => {
    const field = fieldByKey.get(key);
    if (!field || clearedSecrets.has(key)) return true;
    const value = values[key]?.trim();
    return field.kind === "bool" ? value !== "true" : !value && !(field.secret && configuredFields.has(key));
  };
  const errors: Record<string, string> = {};
  for (const { alternatives } of requirements) {
    let closest: string[] | undefined;
    for (const alternative of alternatives) {
      const absent = alternative.filter(missing);
      if (!closest || absent.length < closest.length) closest = absent;
      if (!absent.length) break;
    }
    for (const key of closest ?? []) if (fieldByKey.has(key)) errors[key] = message;
  }
  return errors;
}

export function channelServerValidationErrors(
  fields: ChannelConfigField[],
  missingFields: string[],
  message: string,
): Record<string, string> {
  const missing = new Set(missingFields);
  return Object.fromEntries(
    fields
      .filter((field) => missing.has(field.key) || missing.has(field.key.split(".").at(-1) ?? ""))
      .map((field) => [field.key, message]),
  );
}

export function focusFirstChannelFieldError(errors: Record<string, string>) {
  const key = Object.keys(errors)[0];
  if (!key) return;
  window.requestAnimationFrame(() => {
    document.getElementById(channelFieldInputId(key))?.focus();
  });
}
