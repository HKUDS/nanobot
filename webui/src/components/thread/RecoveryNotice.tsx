import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { LoadingRing } from "@/components/ui/loading-ring";
import { PersistentToast } from "@/components/ui/toast";
import {
  modelFailureLine, isConfigModelRequestFailure, isImageRequestFailure, resolveModelRequestFailureCopy,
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

type RecoveryActionState =
  | { phase: "pending"; kind: "continue" | "dismiss" }
  | { phase: "submitted" }
  | { phase: "failed" };

export function RecoveryNotice(props: RecoveryNoticeProps) {
  const { status, recovery_id } = props.state;
  if (status !== "awaiting_user" && status !== "failed") return null;
  return <RecoveryDecision key={`${recovery_id}:${status}`} {...props} />;
}

function RecoveryDecision({ state, onContinue, onDismiss, onOpenSettings, onInspectImagePreset,
  imageInputBlocked, providerLabel }: RecoveryNoticeProps) {
  const { t, i18n } = useTranslation();
  const [action, setAction] = useState<RecoveryActionState>();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  if (action?.phase === "submitted") return null;

  const pending = action?.phase === "pending";
  const failed = action?.phase === "failed";
  const { reason, failure_error_kind: errorKind, can_continue, status } = state;
  const modelError = reason === "model_request_failed";
  const failureLine = modelError && modelFailureLine(errorKind, i18n);
  const modelFailure = modelError && !failureLine ? resolveModelRequestFailureCopy({ errorKind }, t) : null;
  const imageFailure = isImageRequestFailure(errorKind);
  const reasonKey = reason === "restart_requires_confirmation" ? "recovery.restart"
    : reason === "tool_state_unknown" ? "recovery.uncertainTool"
    : reason === "loop_guard" ? "recovery.interruptedAgain"
    : status === "failed" || reason === "checkpoint_invalid" ? "recovery.failed" : "recovery.interrupted";
  const title = failureLine || modelFailure?.title || t(reasonKey);
  const detail = can_continue === false || status === "failed" ? t("recovery.failedHelp")
    : modelFailure && !imageFailure && state.reply_preserved ? t("recovery.replyPreserved")
    : failureLine ? null : modelFailure?.body ?? t("recovery.review");

  const decision = (kind: "continue" | "dismiss", label: string, operation: () => Promise<void>) => ({
    label,
    disabled: pending,
    run() {
      if (pending) return;
      setAction({ phase: "pending", kind });
      let task: Promise<void>;
      try {
        task = Promise.resolve(operation());
      } catch {
        setAction({ phase: "failed" });
        return;
      }
      void task.then(
        () => { if (mountedRef.current) setAction({ phase: "submitted" }); },
        () => { if (mountedRef.current) setAction({ phase: "failed" }); },
      );
    },
  });
  const resume = can_continue === false || (errorKind === "unsupported_image" && imageInputBlocked)
    ? undefined : decision("continue", t("recovery.continue"), onContinue);
  const open = modelFailure && (imageFailure ? onInspectImagePreset : onOpenSettings);
  const settings = open ? {
    label: t(imageFailure ? "settings.models.viewPreset" : "thread.composer.reauthSettings"),
    disabled: pending,
    run: open,
  } : undefined;
  const [primary, extra] = settings && (isConfigModelRequestFailure(errorKind) || !resume)
    ? [settings, resume]
    : [resume, settings];

  const diagnostics = [
    ["providerLabel", providerLabel?.trim() || state.failure_provider?.trim(), "min-w-0 truncate text-foreground"],
    ["modelLabel", state.failure_model?.trim(), "min-w-0 break-all font-mono text-[11px] text-foreground"],
    ["errorSummaryLabel", state.failure_detail?.trim(), "break-words font-mono text-[11px] leading-4 text-foreground/90"],
  ] as const;
  const rows = diagnostics.filter(([, value]) => value);
  const message = action?.phase === "pending"
    ? t(action.kind === "continue" ? "recovery.resuming" : "recovery.dismissing")
    : failed ? t("recovery.actionFailed") : title;

  return <PersistentToast tone="error"
    busy={pending}
    icon={pending ? <LoadingRing className="size-3.5 shrink-0" /> : undefined}
    message={message}
    action={primary}
    extraAction={extra}
    secondaryAction={decision("dismiss", t("recovery.dismiss"), onDismiss)}
    details={detail || rows.length || failed ? { label: t("recovery.details"), content: <div className="space-y-2.5 p-3 text-sm">
      {failed && <p>{title}</p>}
      {detail && <p>{detail}</p>}
      {rows.length > 0 && <dl data-testid="recovery-diagnostics"
        className="space-y-1.5 rounded-compact border border-border/70 bg-muted/50 px-2.5 py-2 text-xs leading-5">
        {rows.map(([key, value, style]) => {
          const summary = key === "errorSummaryLabel";
          return <div key={key} className={summary ? "space-y-0.5" : "flex min-w-0 items-baseline gap-2"}>
            <dt className={summary ? "font-medium text-muted-foreground" : "shrink-0 font-medium text-muted-foreground"}>{t(`recovery.${key}`)}</dt>
            <dd className={style}>{value}</dd>
          </div>;
        })}
      </dl>}
    </div> } : undefined} />;
}
