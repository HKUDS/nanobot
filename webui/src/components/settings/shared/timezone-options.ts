export interface TimezoneRequest {
  locale: string;
  zones: string[];
  at: number;
}

export function describeTimezones({ locale, zones, at }: TimezoneRequest) {
  return zones.map((zone) => {
    const label = (language: string, timeZoneName: "longGeneric" | "longOffset") =>
      new Intl.DateTimeFormat(language, { timeZone: zone, timeZoneName })
        .formatToParts(at).find((part) => part.type === "timeZoneName")?.value;
    let detail: string;
    let offset = "";
    try {
      detail = label(locale, "longGeneric") ?? zone;
      offset = (label("en", "longOffset") ?? "").replace("GMT", "UTC");
    } catch {
      // Keep aliases accepted by the gateway even if this browser cannot format them.
      detail = zone;
    }
    const searchable = `${zone.replaceAll("_", " ")} ${zone} ${detail} ${offset}`.toLocaleLowerCase(locale);
    return { zone, detail, offset, searchable };
  });
}
