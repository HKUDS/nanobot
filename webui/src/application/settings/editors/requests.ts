export function providerJsonValue(value: Record<string, unknown> | null | undefined): string {
  return value && Object.keys(value).length > 0 ? JSON.stringify(value, null, 2) : "";
}

export function parseProviderObject(value: string): Record<string, unknown> | null {
  if (!value.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export function requestDraft(row?: {
  extra_headers?: Record<string, string> | null;
  extra_query?: Record<string, string> | null;
  extra_body?: Record<string, unknown> | null;
}) {
  return {
    extraHeaders: providerJsonValue(row?.extra_headers),
    extraQuery: providerJsonValue(row?.extra_query),
    extraBody: providerJsonValue(row?.extra_body),
  };
}

export function changedFields<T extends object>(saved: T, form: T, equal: (key: keyof T) => boolean) {
  const patch: Partial<T> = {};
  for (const key in saved) {
    if (!equal(key)) patch[key] = form[key];
  }
  return patch;
}
