import { useEffect, useId, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, X } from "@/icons";
import { ConnectionDetails } from "./ConnectionDetails";
import { AnimatePresence, LayoutGroup, m } from "motion/react";
import { useTranslation } from "react-i18next";

import { channelTranslator } from "@/channel-plugins/i18n";
import { channelUiPresentation } from "@/channel-plugins/registry";
import { Button } from "@/components/ui/button";
import { floatingSurfaceElevationClassName } from "@/components/ui/floating-surface";
import { HoverHint } from "@/components/ui/hover-hint";
import { MOTION_EASE, MOTION_SPRINGS } from "@/components/ui/motion-presets";
import {
  AnimatedPresencePanel, BlurMorph, RollingNumber, SegmentedHighlight, ShakeBox, useMotionAllowed,
} from "@/components/ui/motion-primitives";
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

function formatCode(raw: string) {
  const code = raw.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toUpperCase();
  return code.length > 4 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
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
  const title = t("app.pairing.title", "Pair a chat user");
  const codeLabel = t("app.pairing.code", "Pairing code");
  const snoozeLabel = t("app.pairing.snooze", "Handle later");
  const matching = match && busyCode === match.code;
  const expired = request.expires_in_seconds != null && request.expires_in_seconds <= 0;
  const expires = formatPairingExpiryLabel(request.expires_in_seconds, t);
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
        className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40">
        <Icon className="h-3.5 w-3.5" aria-hidden />
      </button>
    );
  }
  function decision(label: string, style: string, run: () => void) {
    return (
      <button type="button" disabled={busy} onClick={run} className={cn(
        "rounded py-0.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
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
        "w-[min(calc(100vw-2rem),24rem)] rounded-modal",
        floatingSurfaceElevationClassName,
        "p-4 motion-safe:animate-in fade-in-0 slide-in-from-top-2 duration-200",
      )}>
      <div className="flex items-start gap-3">
        <PairingChannelBadge channel={channel} presentation={presentation} />
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[15px] font-semibold tracking-[-0.01em]">{title}</p>
              {sender && (
                <p className="mt-0.5 truncate select-text text-[12px] leading-4 text-muted-foreground">
                  {`${channelName}: ${sender}`}
                </p>
              )}
              <p className="mt-1 text-pretty text-[13px] leading-5 text-muted-foreground"
                role={delivery === "failed" ? "alert" : delivery === "sending" ? "status" : undefined}>
                {delivery === "failed" ? t("app.pairing.deliveryFailed", {
                  defaultValue: "Couldn't send the pairing code. Check this bot's send-message permissions and gateway logs, then send it another private message to retry.",
                }) : delivery === "sending" ? t("app.pairing.deliverySending", {
                  defaultValue: "Sending a pairing code to your chat. If it doesn't arrive, send the bot another private message to retry.",
                }) : t("app.pairing.description", "Enter the pairing code shown in the chat.")}
              </p>
            </div>
            <HoverHint content={snoozeLabel} side="bottom">
              <button type="button" aria-label={snoozeLabel} onClick={dismiss}
                className="icon-action rounded-full p-1 text-muted-foreground transition hover:bg-muted hover:text-foreground">
                <X className="h-4 w-4" aria-hidden />
              </button>
            </HoverHint>
          </div>
          {blocked ? (
            <ConnectionDetails lazy className="mt-3 text-[12.5px] text-muted-foreground"
              summary={t("app.pairing.haveCode", "Already received a code?")}>
              {codeInput}
            </ConnectionDetails>
          ) : <>
            <label className="mt-4 block text-[12.5px] font-medium text-foreground">{codeLabel}</label>
            {codeInput}
          </>}
          {(!blocked || total > 1 || onDeny) && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[12.5px] text-muted-foreground">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                {(matching || !blocked) && (
                  <BlurMorph contentKey={matching ? `matched:${request.code}` : `expires:${expires}`} className="justify-start">
                    <span role={matching || expired ? "status" : undefined}>
                      {matching ? t("app.pairing.matched", {
                        defaultValue: "Matched {{channel}}. Connecting...", channel: channelName,
                      }) : expires}
                    </span>
                  </BlurMorph>
                )}
                {total > 1 && (
                  <span className="inline-flex shrink-0 items-center gap-1">
                    <RollingNumber value={t("app.pairing.queueCount", { defaultValue: "{{count}} pending", count: total })}
                      numericValue={total} className="shrink-0" />
                    {requests.length > 1 && (
                      <span className="inline-flex items-center gap-0.5">
                        {step(-1)}
                        <span className="tabular-nums text-[11.5px]">
                          {t("app.pairing.queuePosition", {
                            defaultValue: "{{current}} / {{total}}", current: index + 1, total: requests.length,
                          })}
                        </span>
                        {step(1)}
                      </span>
                    )}
                  </span>
                )}
              </div>
              {onDeny && (confirmingDeny ? (
                <div className="flex shrink-0 items-center gap-1">
                  {decision(t("common.cancel", "Cancel"),
                    "px-1.5 text-[12px] text-muted-foreground hover:bg-muted hover:text-foreground",
                    () => setConfirmingDeny(false))}
                  {decision(t("app.pairing.confirmDeny", "Confirm deny"),
                    "bg-destructive/12 px-2 text-[12px] text-destructive hover:bg-destructive/20",
                    () => { reset(); onDeny(request.code); })}
                </div>
              ) : decision(t("app.pairing.deny", "Deny"),
                "shrink-0 px-1.5 text-[12.5px] text-muted-foreground hover:bg-destructive/10 hover:text-destructive",
                () => setConfirmingDeny(true)))}
            </div>
          )}
          <AnimatedPresencePanel open={showNoMatch}>
            {showNoMatch && (
              <p id={noMatchId} role="alert" className="mt-2 text-[12px] leading-5 text-destructive">
                {t("app.pairing.noMatch", "No pending request matches this code.")}
              </p>
            )}
          </AnimatedPresencePanel>
          <AnimatedPresencePanel open={Boolean(error)}>
            {error && (
              <div className="mt-2 space-y-2">
                <p id={errorId} role="alert" className="text-[12px] leading-5 text-destructive">{error}</p>
                {retry && (
                  <Button variant="outline" size="sm" disabled={busy} onClick={retry}>{t("common.retry", "Retry")}</Button>
                )}
              </div>
            )}
          </AnimatedPresencePanel>
        </div>
      </div>
    </div>
  );
}

function PairingChannelBadge({ channel, presentation }: {
  channel: string;
  presentation: ReturnType<typeof channelUiPresentation>;
}) {
  const color = presentation?.color ?? "#10B981";
  const { logoUrl, onLogoError, onLogoLoad } = useLogoFallback(presentation?.logoUrl ? [presentation.logoUrl] : undefined);
  return (
    <div className="mt-0.5 grid h-10 w-10 shrink-0 place-items-center overflow-hidden rounded-2xl border bg-background shadow-sm"
      style={{
        borderColor: `${color}30`,
        boxShadow: `inset 0 0 0 1px ${color}14, 0 1px 2px rgba(15,23,42,0.06)`,
      }} aria-hidden>
      {logoUrl ? (
        <img src={logoUrl} alt="" decoding="async" loading="lazy" className="h-6 w-6 object-contain"
          onLoad={onLogoLoad} onError={onLogoError} />
      ) : (
        <span className="text-[11px] font-bold tracking-[-0.02em]" style={{ color }}>
          {presentation?.initials ?? channel.slice(0, 2).toUpperCase()}
        </span>
      )}
    </div>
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
  const allowed = useMotionAllowed();
  const layoutGroupId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [selection, setSelection] = useState<{ start: number; end: number } | null>(null);
  const compact = value.replace("-", "");
  const focused = selection !== null && !disabled;
  const caretPos = focused && selection.start === selection.end ? selection.start : -1;
  const activeIndex = Math.min(caretPos, 7);

  function syncSelection(input: HTMLInputElement) {
    const slot = (offset: number | null) => input.value.slice(0, offset ?? undefined).replace("-", "").length;
    setSelection({ start: slot(input.selectionStart), end: slot(input.selectionEnd) });
  }

  const celebrating = disabled && matched;
  const caretTone = invalid ? "bg-destructive/80" : "bg-foreground/75";

  function renderCharacter(char: string) {
    if (!allowed) return char || " ";
    return (
      <AnimatePresence mode="popLayout" initial={false}>
        {char ? (
          <m.span key={`char-${char}`}
            initial={{ opacity: 0, scale: 0.65, y: 3, filter: "blur(2px)" }}
            animate={{ opacity: 1, scale: 1, y: 0, filter: "blur(0px)" }}
            exit={{ opacity: 0, scale: 0.65, filter: "blur(2px)" }}
            transition={MOTION_SPRINGS.snappy}>
            {char}
          </m.span>
        ) : <m.span key="empty" className="select-none">{" "}</m.span>}
      </AnimatePresence>
    );
  }

  function renderCaret(placement: "center" | "start" | "end") {
    const className = cn(
      "pointer-events-none w-[1.5px] rounded-full",
      caretTone,
      placement === "center" ? "absolute h-4" : "absolute inset-y-2",
      placement === "start" && "start-1",
      placement === "end" && "end-1",
    );
    if (!allowed) return <span aria-hidden data-pairing-caret={placement} className={className} />;
    return (
      <m.span aria-hidden data-pairing-caret={placement} className={className}
        initial={{ opacity: 1 }} animate={{ opacity: [1, 1, 0, 0] }}
        transition={{ duration: 1.05, repeat: Infinity, times: [0, 0.45, 0.5, 0.95], ease: "linear" }} />
    );
  }

  const slots = Array.from({ length: 8 }, (_, index) => {
    const char = compact[index] ?? "";
    const highlighted = index === activeIndex;
    const selected = focused && index >= selection.start && index < selection.end;
    const className = cn(
      "relative grid h-10 w-7 place-items-center rounded-xl border",
      "bg-background/80 font-mono text-[16px] font-semibold uppercase",
      "text-foreground transition-colors duration-150",
      selected ? "border-foreground/40 bg-primary/15 text-foreground"
        : matched ? "border-emerald-500/45 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
        : invalid ? "border-destructive/55 bg-destructive/5 text-destructive"
        : highlighted ? "border-foreground/30 bg-background text-foreground"
        : char ? "border-border/80 bg-background text-foreground"
        : "border-border/55 bg-muted/35 text-muted-foreground",
    );
    const content = <>
      {highlighted && (
        <SegmentedHighlight layoutId="pairing-otp-focus" transition={MOTION_SPRINGS.snappy}
          className={cn(
            "pointer-events-none absolute -inset-px rounded-xl border-[1.5px] ring-2",
            invalid ? "border-destructive/80 ring-destructive/15" : "border-foreground/75 ring-foreground/10",
          )} />
      )}
      {renderCharacter(char)}
      {highlighted && renderCaret(!char ? "center" : caretPos > index ? "end" : "start")}
    </>;
    if (!allowed) return <div key={index} data-slot-index={index} className={className}>{content}</div>;
    return (
      <m.div key={index} data-slot-index={index} className={className}
        animate={celebrating ? { scale: [1, 1.07, 1], opacity: [1, 0.78, 1] } : { scale: 1, opacity: 1 }}
        transition={celebrating ? {
          duration: 0.55, delay: index * 0.035, ease: MOTION_EASE, repeat: Infinity, repeatDelay: 0.45,
        } : MOTION_SPRINGS.snappy}>
        {content}
      </m.div>
    );
  });
  return (
    <div dir="ltr" className={cn(
      "relative mt-2 rounded-2xl border border-transparent p-1 transition duration-150",
      focused ? "border-ring/20 bg-muted/35" : "bg-transparent",
    )} onClick={() => inputRef.current?.focus()}>
      <input ref={inputRef} value={value} disabled={disabled}
        aria-label={ariaLabel} aria-invalid={invalid || undefined} aria-describedby={ariaDescribedBy}
        inputMode="text" autoCapitalize="characters" autoComplete="off" autoCorrect="off" spellCheck={false} maxLength={9}
        onFocus={(event) => syncSelection(event.currentTarget)}
        onBlur={() => setSelection(null)}
        onSelect={(event) => syncSelection(event.currentTarget)}
        onKeyDown={(event) => {
          const input = event.currentTarget;
          const pos = input.selectionStart;
          if (pos !== input.selectionEnd || value[4] !== "-" || event.ctrlKey || event.metaKey || event.altKey) return;
          // Skip the separator, then let the browser move or delete one real character.
          if (pos === 4 && (event.key === "ArrowRight" || event.key === "Delete")) input.setSelectionRange(5, 5);
          if (pos === 5 && (event.key === "ArrowLeft" || event.key === "Backspace")) input.setSelectionRange(4, 4);
        }}
        onClick={(event) => {
          const input = event.currentTarget;
          if (input.selectionStart !== input.selectionEnd) return;
          const slots = input.parentElement!.querySelectorAll("[data-slot-index]");
          const index = Array.from(slots).findIndex((slot) => {
            const rect = slot.getBoundingClientRect();
            return event.clientX < rect.left + rect.width / 2;
          });
          const pos = index < 0 ? value.length : index > 4 ? index + 1 : index;
          input.setSelectionRange(pos, pos);
          syncSelection(input);
        }}
        onChange={(event) => {
          const input = event.currentTarget;
          const formatted = formatCode(input.value);
          if (formatted !== input.value) {
            const caret = formatCode(input.value.slice(0, input.selectionStart ?? undefined)).length;
            input.value = formatted;
            input.setSelectionRange(caret, caret);
          }
          syncSelection(input);
          onChange(formatted);
        }}
        className="absolute inset-0 z-10 h-full w-full cursor-text opacity-0 disabled:cursor-default" />
      <LayoutGroup id={layoutGroupId}>
        <ShakeBox trigger={invalid ? `invalid-${value}` : false}>
          <div className="pointer-events-none flex items-center gap-1.5">
            {slots.slice(0, 4)}
            <div className="mx-0.5 h-px w-2.5 rounded-full bg-muted-foreground/35" />
            {slots.slice(4)}
          </div>
        </ShakeBox>
      </LayoutGroup>
    </div>
  );
}

function formatPairingExpiryLabel(seconds: number | null | undefined, t: ReturnType<typeof useTranslation>["t"]) {
  if (seconds != null && seconds <= 0) return t("app.pairing.codeExpired", "Pairing code expired.");
  const expires = seconds == null ? t("app.pairing.expiresSoon", "soon")
    : seconds < 60 ? t("app.pairing.expiresSeconds", { defaultValue: "{{count}}s", count: seconds })
    : t("app.pairing.expiresMinutes", { defaultValue: "{{count}} min", count: Math.ceil(seconds / 60) });
  return t("app.pairing.expiresInline", { defaultValue: "Code expires {{expires}}.", expires });
}
