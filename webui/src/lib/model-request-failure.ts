import type { i18n, TFunction } from "i18next";
import { contextWindowFailureLine } from "../../../packages/client-events/turn-failure";

export interface ModelRequestFailureDetails {
  errorKind?: string;
  attempts?: number;
}

export function modelFailureLine(errorKind: string | undefined, i18n: i18n) {
  if (errorKind === "context_window_exceeded") return contextWindowFailureLine(i18n.resolvedLanguage ?? i18n.language);
  if (errorKind === "empty_final_response_length") return i18n.t("errors.modelRequestFailed.emptyFinalResponseLength");
  if (errorKind === "empty_final_response") return i18n.t("errors.modelRequestFailed.emptyFinalResponse");
  return null;
}

export function isImageRequestFailure(errorKind?: string): boolean {
  return errorKind === "unsupported_image" || errorKind === "image_request_rejected";
}

export function isConfigModelRequestFailure(errorKind?: string): boolean {
  return errorKind === "authentication" || errorKind === "billing" || errorKind === "connection";
}

export function resolveModelRequestFailureCopy(
  details: ModelRequestFailureDetails,
  t: TFunction,
): { title: string; body: string } {
  if (isImageRequestFailure(details.errorKind)) {
    return {
      title: t(details.errorKind === "unsupported_image"
        ? "errors.modelRequestFailed.imageInputTitle"
        : "errors.modelRequestFailed.imageRequestRejectedTitle"),
      body: t("errors.modelRequestFailed.imageInputBody"),
    };
  }
  let titleKey = "errors.modelRequestFailed.unknownTitle";
  if (details.errorKind === "billing") {
    titleKey = "errors.modelRequestFailed.billingTitle";
  } else if (details.errorKind === "authentication") {
    titleKey = "errors.modelRequestFailed.authenticationTitle";
  } else if (details.errorKind === "connection") {
    titleKey = "errors.modelRequestFailed.connectionTitle";
  } else if (details.errorKind === "timeout") {
    titleKey = "errors.modelRequestFailed.timeoutTitle";
  } else if (details.errorKind === "rate_limit") {
    titleKey = "errors.modelRequestFailed.rateLimitTitle";
  } else if (details.errorKind === "server") {
    titleKey = "errors.modelRequestFailed.serverTitle";
  }
  const attempts = details.attempts;
  let bodyKey = "errors.modelRequestFailed.body";
  if (details.errorKind === "billing") {
    bodyKey = "errors.modelRequestFailed.billingBody";
  } else if (details.errorKind === "authentication") {
    bodyKey = "errors.modelRequestFailed.authenticationBody";
  } else if (typeof attempts === "number" && Number.isInteger(attempts) && attempts > 0) {
    bodyKey = "errors.modelRequestFailed.bodyWithAttempt";
  }

  return {
    title: t(titleKey),
    body: t(bodyKey, { attempts }),
  };
}
