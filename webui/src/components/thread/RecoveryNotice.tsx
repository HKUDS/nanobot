import { useState } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { PersistentToast } from "@/components/ui/toast";
import {
  emptyFinalMessageKey,
  isConfigModelRequestFailure,
  isImageRequestFailure,
  resolveModelRequestFailureCopy,
} from "@/lib/model-request-failure";
import type { RecoveryState } from "@/lib/types";

interface RecoveryNoticeProps {
  state: RecoveryState;
  onContinue: () => Promise<void>;
  onDismiss: () => Promise<void>;
  onOpenSettings?: () => void;
  onInspectImagePreset?: () => void;
  imageInputBlocked?: boolean;
  providerLabel?: string;
}

export function RecoveryNotice(props: RecoveryNoticeProps) {
  const { status, recovery_id } = props.state;
  // A resuming or resolved task is no longer a decision. If it is interrupted
  // again, even with the same ID, start with a fresh pair of actions.
  if (status !== "awaiting_user" && status !== "failed") return null;
  return <RecoveryDecision key={`${recovery_id}:${status}`} {...props} />;
}

function RecoveryDecision({
  state,
  onContinue,
  onDismiss,
  onOpenSettings,
  onInspectImagePreset,
  imageInputBlocked,
  providerLabel,
}: RecoveryNoticeProps) {
  const { t } = useTranslation();
  const [submitted, setSubmitted] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);
  if (submitted) return null;

  const emptyFinalKey = state.reason === "model_request_failed" && emptyFinalMessageKey(state.failure_error_kind);
  const modelFailure = state.reason === "model_request_failed" && !emptyFinalKey
    ? resolveModelRequestFailureCopy({ errorKind: state.failure_error_kind }, t) : null;
  const imageFailure = modelFailure !== null && isImageRequestFailure(state.failure_error_kind);
  const configFailure = modelFailure !== null && isConfigModelRequestFailure(state.failure_error_kind);
  const openSettings = modelFailure && (imageFailure ? onInspectImagePreset : onOpenSettings);
  const promoteSettingsAction = Boolean(configFailure && openSettings);
  const canContinue = state.can_continue !== false && !(state.failure_error_kind === "unsupported_image" && imageInputBlocked);
  const reasonKey = state.reason === "restart_requires_confirmation" ? "recovery.restart"
    : state.reason === "tool_state_unknown" ? "recovery.uncertainTool"
    : state.reason === "loop_guard" ? "recovery.interruptedAgain"
    : state.status === "failed" || state.reason === "checkpoint_invalid" ? "recovery.failed" : "recovery.interrupted";
  const title = emptyFinalKey ? t(emptyFinalKey) : modelFailure?.title ?? t(reasonKey);
  const detail = state.can_continue === false || state.status === "failed" ? t("recovery.failedHelp")
    : modelFailure && !imageFailure && state.reply_preserved ? t("recovery.replyPreserved")
    : emptyFinalKey ? null : modelFailure?.body ?? t("recovery.review");

  const diagnosticProvider = providerLabel?.trim() || state.failure_provider?.trim() || null;
  const diagnosticModel = state.failure_model?.trim() || null;
  const diagnosticDetail = state.failure_detail?.trim() || null;
  const hasDiagnostics = Boolean(diagnosticProvider || diagnosticModel || diagnosticDetail);

  const run = (operation: () => Promise<void>) => {
    setSubmitted(true);
    void operation().catch(() => {
      setSubmitted(false);
      setActionFailed(true);
    });
  };
  const primaryAction = promoteSettingsAction && openSettings
    ? { label: t("thread.composer.reauthSettings"), run: openSettings }
    : canContinue
      ? { label: t("recovery.continue"), run: () => run(onContinue) }
      : undefined;
  const hasDetails = Boolean(
    detail
    || hasDiagnostics
    || (openSettings && !promoteSettingsAction)
    || (promoteSettingsAction && canContinue)
    || actionFailed,
  );
  return <PersistentToast tone="error" message={actionFailed ? t("recovery.actionFailed") : title}
    action={primaryAction}
    secondaryAction={{ label: t("recovery.dismiss"), run: () => run(onDismiss) }}
    details={hasDetails ? { label: t("recovery.details"), content: <div className="space-y-2.5 p-3 text-sm">
      {actionFailed && <p>{title}</p>}
      {detail && <p>{detail}</p>}
      {hasDiagnostics && (
        <dl
          data-testid="recovery-diagnostics"
          className="space-y-1.5 rounded-compact border border-border/70 bg-muted/50 px-2.5 py-2 text-xs leading-5"
        >
          {diagnosticProvider && (
            <div className="flex min-w-0 items-baseline gap-2">
              <dt className="shrink-0 font-medium text-muted-foreground">{t("recovery.providerLabel")}</dt>
              <dd className="min-w-0 truncate text-foreground">{diagnosticProvider}</dd>
            </div>
          )}
          {diagnosticModel && (
            <div className="flex min-w-0 items-baseline gap-2">
              <dt className="shrink-0 font-medium text-muted-foreground">{t("recovery.modelLabel")}</dt>
              <dd className="min-w-0 break-all font-mono text-[11px] text-foreground">{diagnosticModel}</dd>
            </div>
          )}
          {diagnosticDetail && (
            <div className="space-y-0.5">
              <dt className="font-medium text-muted-foreground">{t("recovery.errorSummaryLabel")}</dt>
              <dd className="break-words font-mono text-[11px] leading-4 text-foreground/90">{diagnosticDetail}</dd>
            </div>
          )}
        </dl>
      )}
      {openSettings && !promoteSettingsAction && <Button variant="link" size="sm" className="h-auto p-0" onClick={openSettings}>
        {t(imageFailure ? "settings.models.viewPreset" : "thread.composer.reauthSettings")}
      </Button>}
      {promoteSettingsAction && canContinue && <Button variant="link" size="sm" className="h-auto p-0" onClick={() => run(onContinue)}>
        {t("recovery.continue")}
      </Button>}
    </div> } : undefined} />;
}
