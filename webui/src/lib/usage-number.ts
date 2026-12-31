const COMPACT_THRESHOLD = 10_000;

interface UsageNumberFormats {
  display: (value: number) => string;
  exact: (value: number) => string;
}

interface UsageFormats extends UsageNumberFormats {
  compact: (value: number) => string;
  percent: (value: number) => string;
  seconds: (value: number) => string;
  date: (date: string) => string;
}

const formatsByLocale = new Map<string, UsageFormats>();

export function usageFormats(locale: string): UsageFormats {
  const cached = formatsByLocale.get(locale);
  if (cached) return cached;
  const compact = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
  const exact = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  const seconds = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const date = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone: "UTC" });
  const formats: UsageFormats = {
    display: (value) => (Math.abs(value) >= COMPACT_THRESHOLD ? compact.format(value) : exact.format(value)),
    exact: (value) => exact.format(value),
    compact: (value) => compact.format(value),
    percent: (value) => percent.format(value),
    seconds: (value) => seconds.format(value / 1000),
    date: (value) => date.format(new Date(`${value}T00:00:00Z`)),
  };
  formatsByLocale.set(locale, formats);
  return formats;
}

export function usageSpeed(measuredOutputTokens: number, generationMs: number): number | null {
  return generationMs > 0 ? measuredOutputTokens / (generationMs / 1000) : null;
}
