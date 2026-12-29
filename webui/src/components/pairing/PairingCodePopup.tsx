import { useEffect, useId, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, X } from "@/icons";
import { ConnectionDetails } from "./ConnectionDetails";
import { useTranslation } from "react-i18next";

import { channelTranslator } from "@/channel-plugins/i18n";
import { channelUiPresentation } from "@/channel-plugins/registry";
import { Button } from "@/components/ui/button";
import { floatingSurfaceElevationClassName } from "@/components/ui/floating-surface";
import { HoverHint } from "@/components/ui/hover-hint";
import { RollingNumber } from "@/components/ui/motion-primitives";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import type { PairingRequestInfo } from "@/lib/types";
import { cn } from "@/lib/utils";

type PopupProps = {
  requests: PairingRequestInfo[];
  total: number;
  busyCode: string | null;
  error: string | null;
  onRetry?: () => void;
  onClearError?: () => void;
  onApprove: (code: string) => void;
  onDeny?: (code: string) => void;
  onDismiss: (request: PairingRequestInfo) => void;
};

function codeChars(raw: string) {
  return raw.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toUpperCase();
}

export function PairingCodePopup({
  requests, total, busyCode, error, onRetry, onClearError, onApprove, onDeny, onDismiss,
}: PopupProps) {
  const { t } = useTranslation();
  const [value, setValue] = useState("");
  const [selectedCode, setSelectedCode] = useState<string | null>(null);
  const [confirmingDeny, setConfirmingDeny] = useState(false);
  const noMatchId = useId();
  const errorId = useId();
  const attemptedCode = useRef<string | null>(null);
  const surfaceRef = useOverlaySurfaceRef<HTMLDivElement>("popup");
  const find = (code: string | null) => requests.find((request) => request.code === code);
  const match = find(value);
  const request = match ?? find(selectedCode)
    ?? requests.find(({ delivery_status }) => !delivery_status || delivery_status === "sent")
    ?? requests[0];
  const busy = Boolean(busyCode);
  const showNoMatch = value.length === 9 && !match && !busy;

  function change(code: string) {
    attemptedCode.current = null;
    setValue(code);
  }
  function reset() {
    change("");
    setConfirmingDeny(false);
  }
  useEffect(() => {
    if (!match || busyCode || attemptedCode.current === match.code) return;
    attemptedCode.current = match.code;
    onApprove(match.code);
  }, [busyCode, match, onApprove]);
  useEffect(() => {
    if (!requests.length) {
      reset();
      setSelectedCode(null);
    } else if (attemptedCode.current && !find(attemptedCode.current)) change("");
  }, [requests]);
  useEffect(() => setConfirmingDeny(false), [request?.code]);

  if (!request) return null;
  const { channel, delivery_status: delivery } = request;
  const blocked = delivery === "failed" || delivery === "sending";
  const sender = request.sender_id?.trim();
  const channelKey = channel.trim().toLowerCase().split(/[.:]/)[0];
  const presentation = channelUiPresentation(channelKey);
  const fallback = presentation?.displayName ?? channel;
  const channelName = channelKey ? channelTranslator(t, channelKey)("displayName", fallback) : fallback;
  const title = t("app.pairing.title", "Pair account");
  const codeLabel = t("app.pairing.code", "Pairing code");
  const snoozeLabel = t("app.pairing.snooze", "Handle later");
  const matching = match && busyCode === match.code;
  const expired = request.expires_in_seconds != null && request.expires_in_seconds <= 0;
  const retry = onRetry ?? (match ? () => onApprove(match.code) : undefined);
  const index = requests.findIndex((item) => item.code === request.code);
  function dismiss() {
    reset();
    onDismiss(request);
  }
  function step(delta: -1 | 1) {
    const Icon = delta === -1 ? ChevronLeft : ChevronRight;
    const label = delta === -1 ? t("app.pairing.previousRequest", "Previous pairing request")
      : t("app.pairing.nextRequest", "Next pairing request");
    return (
      <button type="button" disabled={busy} aria-label={label}
        onClick={() => {
          setSelectedCode(requests[(index + delta + requests.length) % requests.length].code);
          reset();
          onClearError?.();
        }}
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40">
        <Icon className="h-3.5 w-3.5" aria-hidden />
      </button>
    );
  }
  function decision(label: string, style: string, run: () => void) {
    return (
      <button type="button" disabled={busy} onClick={run} className={cn(
        "touch-target-hit min-h-7 rounded-lg px-2 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
        style,
      )}>{label}</button>
    );
  }
  const codeInput = (
    <PairingCodeSlots value={value} disabled={busy} matched={!!match} invalid={showNoMatch}
      ariaLabel={codeLabel} onChange={change}
      ariaDescribedBy={[showNoMatch && noMatchId, error && errorId].filter(Boolean).join(" ") || undefined} />
  );
  return (
    <div ref={surfaceRef} role="dialog" aria-label={title}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        if (confirmingDeny) setConfirmingDeny(false);
        else dismiss();
      }}
      className={cn(
        "fixed end-4 top-[calc(3.75rem+env(safe-area-inset-top))] z-40",
        "w-[min(calc(100vw-2rem),22rem)] rounded-[20px] px-[18px] pb-2 pt-[13px]",
        floatingSurfaceElevationClassName,
        "motion-safe:animate-in fade-in-0 slide-in-from-top-2 duration-200",
      )}>
      <div className="flex items-center gap-2">
        <PairingChannelBadge channel={channelName} presentation={presentation} />
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
          <p className="text-sm font-semibold">{blocked ? title : t("app.pairing.description", "Enter pairing code")}</p>
          <bdi className="truncate select-text text-[13px] text-muted-foreground">{sender || channelName}</bdi>
        </div>
        <HoverHint content={snoozeLabel} side="bottom">
          <button type="button" aria-label={snoozeLabel} onClick={dismiss}
            className="icon-action touch-target-hit -me-2 size-[30px] rounded-full text-muted-foreground hover:bg-muted hover:text-foreground">
            <X className="size-4" aria-hidden />
          </button>
        </HoverHint>
      </div>
      {blocked ? <>
        <p className="mt-2 text-pretty text-[13px] leading-5 text-muted-foreground"
          role={delivery === "failed" ? "alert" : "status"}>
          {delivery === "failed" ? t("app.pairing.deliveryFailed") : t("app.pairing.deliverySending")}
        </p>
        <ConnectionDetails lazy className="mt-3 text-[12.5px] text-muted-foreground"
          summary={t("app.pairing.haveCode", "Already received a code?")}>
          {codeInput}
        </ConnectionDetails>
      </> : codeInput}
      {(!blocked || matching || showNoMatch || total > 1 || onDeny) && (
        <div className="mt-[9px] flex min-h-[37px] flex-wrap items-center gap-x-3 gap-y-1 border-t border-foreground/10 pt-1 text-xs text-muted-foreground">
          {showNoMatch ? (
            <span id={noMatchId} role="alert" className="text-destructive">
              {t("app.pairing.noMatch", "Code doesn’t match")}
            </span>
          ) : matching ? (
            <span role="status" className="text-emerald-700 dark:text-emerald-300">
              {t("app.pairing.matched", { defaultValue: "Matched {{channel}}. Connecting", channel: channelName })}
            </span>
          ) : !blocked && (
            <span role={expired ? "status" : undefined} className="tabular-nums">
              {formatPairingExpiryLabel(request.expires_in_seconds, t)}
            </span>
          )}
          {total > 1 && (
            <span className="inline-flex items-center gap-1">
              <RollingNumber value={t("app.pairing.queueCount", { defaultValue: "{{count}} pending", count: total })}
                numericValue={total} />
              {requests.length > 1 && <>
                {step(-1)}
                <span className="tabular-nums">
                  {t("app.pairing.queuePosition", {
                    defaultValue: "{{current}} / {{total}}", current: index + 1, total: requests.length,
                  })}
                </span>
                {step(1)}
              </>}
            </span>
          )}
          {onDeny && (confirmingDeny ? (
            <div className="ms-auto flex items-center gap-1">
              {decision(t("common.cancel", "Cancel"), "hover:bg-muted hover:text-foreground", () => setConfirmingDeny(false))}
              {decision(t("app.pairing.confirmDeny", "Confirm deny"),
                "bg-destructive/12 text-destructive hover:bg-destructive/20", () => { reset(); onDeny(request.code); })}
            </div>
          ) : decision(t("app.pairing.deny", "Deny"), "ms-auto -me-2 hover:bg-destructive/10 hover:text-destructive",
            () => setConfirmingDeny(true)))}
        </div>
      )}
      {error && (
        <div className="my-2 space-y-2">
          <p id={errorId} role="alert" className="break-words text-xs text-destructive">{error}</p>
          {retry && <Button variant="outline" size="sm" disabled={busy} onClick={retry}>{t("common.retry", "Retry")}</Button>}
        </div>
      )}
    </div>
  );
}

function PairingChannelBadge({ channel, presentation }: {
  channel: string;
  presentation: ReturnType<typeof channelUiPresentation>;
}) {
  const color = presentation?.color ?? "#10B981";
  const { logoUrl, onLogoError, onLogoLoad } = useLogoFallback(presentation?.logoUrl ? [presentation.logoUrl] : undefined);
  return logoUrl ? (
    <img src={logoUrl} alt={channel} className="size-[21px] shrink-0 object-contain"
      onLoad={onLogoLoad} onError={onLogoError} />
  ) : (
    <span role="img" aria-label={channel} className="grid size-[21px] shrink-0 place-items-center rounded-md text-[9px] font-semibold"
      style={{ color, backgroundColor: `${color}16` }}>
      {presentation?.initials ?? channel.slice(0, 2).toUpperCase()}
    </span>
  );
}

function PairingCodeSlots({ value, disabled, matched, invalid, ariaLabel, ariaDescribedBy, onChange }: {
  value: string;
  disabled: boolean;
  matched: boolean;
  invalid: boolean;
  ariaLabel: string;
  ariaDescribedBy?: string;
  onChange: (value: string) => void;
}) {
  const [selection, setSelection] = useState<{ start: number; end: number } | null>(null);
  const compact = value.replace("-", "");
  const focused = selection !== null && !disabled;

  function syncSelection(input: HTMLInputElement) {
    const slot = (offset: number | null) => codeChars(input.value.slice(0, offset ?? undefined)).length;
    setSelection(input === document.activeElement ? { start: slot(input.selectionStart), end: slot(input.selectionEnd) } : null);
  }

  // Select whole slots in the native input, skipping the automatic separator.
  function selectSlot(input: HTMLInputElement, target: number, anchor?: number) {
    const index = Math.max(0, target);
    const from = anchor ?? index;
    const offset = (slot: number) => slot < 4 ? slot : slot + 1;
    input.setSelectionRange(offset(Math.min(from, index)), offset(Math.max(from, index)) + 1, index < from ? "backward" : "forward");
    syncSelection(input);
  }

  const slots = Array.from({ length: 8 }, (_, index) => {
    const selected = focused && index >= selection.start && index < selection.end;
    return (
      <div key={index} data-slot-index={index} aria-hidden className={cn(
        "grid h-full min-w-0 flex-1 place-items-center",
        invalid ? "text-destructive" : matched ? "text-emerald-700 dark:text-emerald-300" : "text-foreground",
      )}>
        {compact[index] ? (
          <span className={cn("grid h-[37px] w-full max-w-[29px] place-items-center rounded-[7px] motion-safe:transition-colors",
            selected && "bg-foreground/10")}>{compact[index]}</span>
        ) : (
          <span className={cn("translate-y-2 rounded-full bg-current",
            focused && index === selection.start ? "h-[2.5px] w-4" : "h-0.5 w-[13px] opacity-20")} />
        )}
      </div>
    );
  });
  return (
    <div dir="ltr" className="relative -mx-1 mt-[9px] flex h-[51px] items-center font-mono text-[23px] font-medium leading-none">
      <input value={value} disabled={disabled}
        aria-label={ariaLabel} aria-invalid={invalid || undefined} aria-describedby={ariaDescribedBy}
        inputMode="text" autoCapitalize="characters" autoComplete="off" autoCorrect="off" spellCheck={false}
        onFocus={(event) => syncSelection(event.currentTarget)}
        onBlur={() => setSelection(null)}
        onSelect={(event) => syncSelection(event.currentTarget)}
        onKeyDown={(event) => {
          const { key, currentTarget: input } = event;
          if (!selection || event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return;
          if (!["Home", "End", "ArrowLeft", "ArrowRight"].includes(key)) return;
          event.preventDefault();
          const { start, end } = selection;
          const last = Math.max(start, end - 1);
          const backward = input.selectionDirection === "backward";
          const current = backward ? start : last;
          const next = key === "Home" ? 0 : key === "End" ? Math.min(compact.length, 7)
            : current + (key === "ArrowLeft" ? -1 : 1);
          selectSlot(input, next, event.shiftKey ? (backward ? last : start) : undefined);
        }}
        onClick={(event) => {
          const input = event.currentTarget;
          if (input.selectionStart !== input.selectionEnd) return;
          const slots = input.parentElement!.querySelectorAll("[data-slot-index]");
          const index = Array.from(slots).findIndex(slot => event.clientX < slot.getBoundingClientRect().right);
          selectSlot(input, index < 0 ? compact.length : index);
        }}
        onInput={(event) => {
          // Retyping the same character advances the selection without firing React's onChange.
          const input = event.currentTarget;
          const code = codeChars(input.value);
          const next = codeChars(input.value.slice(0, input.selectionStart ?? undefined)).length;
          const deleted = selection && selection.start < selection.end
            && (event.nativeEvent as InputEvent).inputType.startsWith("delete");
          input.value = code.length > 4 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
          selectSlot(input, deleted ? next - 1 : next);
        }}
        onChange={(event) => onChange(event.currentTarget.value)}
        className="absolute inset-0 z-10 h-full w-full cursor-text opacity-0 disabled:cursor-default" />
      {slots.slice(0, 4)}
      <div className="mx-1.5 h-[1.5px] w-[11px] rounded-full bg-foreground/25" />
      {slots.slice(4)}
    </div>
  );
}

function formatPairingExpiryLabel(seconds: number | null | undefined, t: ReturnType<typeof useTranslation>["t"]) {
  if (seconds == null) return t("app.pairing.expiresSoon", "Expires soon");
  if (seconds <= 0) return t("app.pairing.codeExpired", "Pairing code expired.");
  const expires = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return t("app.pairing.expiresInline", { defaultValue: "Expires in {{expires}}", expires });
}
