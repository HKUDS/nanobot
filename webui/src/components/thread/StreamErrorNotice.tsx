import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import { PersistentToast } from "@/components/ui/toast";
import { resolveModelRequestFailureCopy } from "@/lib/model-request-failure";
import type { StreamError } from "@/lib/nanobot-client";

interface StreamErrorNoticeProps {
  error: StreamError;
  onDismiss: () => void;
  onOpenSettings?: () => void;
}

/**
 * Fallback toast for transport-level faults that cannot be attached to a
 * visible failed message. Mount inside ``ThreadToastViewport``.
 */
export function StreamErrorNotice({ error, onDismiss, onOpenSettings }: StreamErrorNoticeProps) {
  const { t } = useTranslation();
  const { title, body } = resolveCopy(error, t);

  return (
    <PersistentToast
      tone="error"
      message={title}
      detail={body}
      action={error.kind === "model_request_failed" && onOpenSettings
        ? { label: t("thread.composer.reauthSettings"), run: onOpenSettings }
        : undefined}
      secondaryAction={{ label: t("common.dismiss"), run: onDismiss }}
    />
  );
}

function resolveCopy(
  error: StreamError,
  t: TFunction,
): { title: string; body: string } {
  switch (error.kind) {
    case "message_too_big":
      return {
        title: t("errors.messageTooBig.title"),
        body: t("errors.messageTooBig.body"),
      };
    case "workspace_scope_rejected":
      return {
        title: t("errors.workspaceScopeRejected.title"),
        body: t("errors.workspaceScopeRejected.body"),
      };
    case "turn_rejected":
      return {
        title: t("errors.turnRejected.title"),
        body: error.detail === "temporary_chat_command_rejected"
          ? t("errors.turnRejected.temporaryCommand") : t("errors.turnRejected.body"),
      };
    case "model_request_failed":
      return resolveModelRequestFailureCopy(error, t);
    default: {
      const _exhaustive: never = error;
      return { title: String(_exhaustive), body: "" };
    }
  }
}
