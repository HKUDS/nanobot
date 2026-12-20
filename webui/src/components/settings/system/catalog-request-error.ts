import type { TFunction } from "i18next";

import { isRequestTimeout } from "@/lib/api";

export function catalogRequestErrorMessage(error: unknown, t: TFunction): string {
  if (isRequestTimeout(error)) return t("settings.mcp.requestTimeout");
  const raw = error instanceof Error ? error.message : String(error);
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      for (const key of ["detail", "error", "message"]) {
        if (typeof parsed[key] === "string" && parsed[key].trim()) {
          return parsed[key].trim();
        }
      }
    } catch {
      // Fall back to the original error string when not JSON.
    }
  }
  return raw;
}
