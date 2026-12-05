import type { TFunction } from "i18next";

import { isRequestTimeout } from "@/lib/api";

export function catalogRequestErrorMessage(error: unknown, t: TFunction): string {
  if (isRequestTimeout(error)) return t("settings.mcp.requestTimeout");
  return error instanceof Error ? error.message : String(error);
}
