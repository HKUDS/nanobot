import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, ShieldCheck, X } from "@/icons";
import { AnimatePresence, LayoutGroup, motion } from "motion/react";
import { useTranslation } from "react-i18next";

import { channelTranslator } from "@/channel-plugins/i18n";
import { channelUiPresentation } from "@/channel-plugins/registry";
import { Button } from "@/components/ui/button";
import { floatingSurfaceElevationClassName } from "@/components/ui/floating-surface";
import { HoverHint } from "@/components/ui/hover-hint";
import { MOTION_EASE, MOTION_SPRINGS } from "@/components/ui/motion-presets";
import {
  AnimatedPresencePanel,
  BlurMorph,
  RollingNumber,
  SegmentedHighlight,
  ShakeBox,
  useMotionAllowed,
} from "@/components/ui/motion-primitives";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import type { PairingRequestInfo } from "@/lib/types";
import { cn } from "@/lib/utils";

export function PairingCodePopup({
  requests,
  total,
  busyCode,
  error,
  onRetry,
  onClearError,
  onApprove,
  onDeny,
  onDismiss,
}: {
  requests: PairingRequestInfo[];
  total: number;
  busyCode: string | null;
  error: string | null;
  onRetry?: () => void;
  onClearError?: () => void;
  onApprove: (code: string) => void;
  onDeny?: (code: string) => void;
  onDismiss: (request: PairingRequestInfo) => void;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useState("");
  const [selectedCode, setSelectedCode] = useState<string | null>(null);
  const [confirmingDeny, setConfirmingDeny] = useState(false);
  const noMatchId = useId();
  const errorId = useId();
  const attemptedCode = useRef<string | null>(null);
  const surfaceRef = useOverlaySurfaceRef<HTMLDivElement>("popup");
  const normalizedCode = normalizePairingCode(value);
  const matchedRequest = useMemo(
    () => requests.find((request) => request.code === normalizedCode) ?? null,
    [normalizedCode, requests],
  );
  // Keep delivered and legacy requests usable even when another bot cannot reply.
  const firstRequest = requests.find((request) => (
    !request.delivery_status || request.delivery_status === "sent"
  )) ?? requests[0] ?? null;
  const selectedRequest = useMemo(
    () => (selectedCode ? requests.find((request) => request.code === selectedCode) ?? null : null),
    [requests, selectedCode],
  );
  const displayRequest = matchedRequest ?? selectedRequest ?? firstRequest;
  const displayIndex = displayRequest ? Math.max(0, requests.findIndex((request) => request.code === displayRequest.code)) : 0;
  const deliveryBlocked = displayRequest?.delivery_status === "failed"
    || displayRequest?.delivery_status === "sending";
  const expiresLabel = formatPairingExpiryLabel(displayRequest?.expires_in_seconds, t);
  const isCompleteCode = normalizedCode.length === 9;
  const showNoMatch = isCompleteCode && !matchedRequest && !busyCode;

  useEffect(() => {
    if (!matchedRequest || busyCode || attemptedCode.current === matchedRequest.code) return;
    attemptedCode.current = matchedRequest.code;
    onApprove(matchedRequest.code);
  }, [busyCode, matchedRequest, onApprove]);

  useEffect(() => {
    if (!requests.length) {
      setValue("");
      setSelectedCode(null);
      setConfirmingDeny(false);
      attemptedCode.current = null;
      return;
    }
    if (attemptedCode.current && !requests.some((request) => request.code === attemptedCode.current)) {
      setValue("");
      attemptedCode.current = null;
    }
  }, [requests]);

  useEffect(() => {
    setConfirmingDeny(false);
  }, [displayRequest?.code]);

  if (!displayRequest) return null;

  const senderId = displayRequest.sender_id?.trim();
  const displayChannelName = localizedPairingChannelLabel(displayRequest.channel, t);
  const snoozeLabel = t("app.pairing.snooze", { defaultValue: "Handle later" });
  const describedBy = [showNoMatch ? noMatchId : null, error ? errorId : null].filter(Boolean).join(" ") || undefined;
  const retryHandler = onRetry ?? (matchedRequest ? () => onApprove(matchedRequest.code) : undefined);

  const dismissRequest = (request: PairingRequestInfo) => {
    setValue("");
    setConfirmingDeny(false);
    attemptedCode.current = null;
    onDismiss(request);
  };

  const stepRequest = (delta: number) => {
    if (requests.length <= 1) return;
    const nextIndex = (displayIndex + delta + requests.length) % requests.length;
    setSelectedCode(requests[nextIndex].code);
    setValue("");
    setConfirmingDeny(false);
    attemptedCode.current = null;
    onClearError?.();
  };

  const codeInput = (
    <PairingCodeSlots
      value={value}
      disabled={Boolean(busyCode)}
      matched={Boolean(matchedRequest)}
      invalid={showNoMatch}
      ariaLabel={t("app.pairing.code", { defaultValue: "Pairing code" })}
      ariaDescribedBy={describedBy}
      onChange={(next) => {
        attemptedCode.current = null;
        setValue(formatPairingCodeInput(next));
      }}
    />
  );

  return (
    <div
      ref={surfaceRef}
      role="dialog"
      aria-live="polite"
      aria-label={t("app.pairing.title", { defaultValue: "Pair a chat user" })}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          if (confirmingDeny) {
            setConfirmingDeny(false);
          } else {
            dismissRequest(displayRequest);
          }
        }
      }}
      className={cn(
        "fixed end-4 top-[calc(3.75rem+env(safe-area-inset-top))] z-40",
        "w-[min(calc(100vw-2rem),24rem)] rounded-modal",
        floatingSurfaceElevationClassName,
        "p-4",
        "motion-safe:animate-in fade-in-0 slide-in-from-top-2 duration-200",
      )}
    >
      <div className="flex items-start gap-3">
        <PairingChannelBadge channel={displayRequest.channel} />
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[15px] font-semibold tracking-[-0.01em]">
                {t("app.pairing.title", { defaultValue: "Pair a chat user" })}
              </p>
              {senderId ? (
                <p className="mt-0.5 truncate select-text text-[12px] leading-4 text-muted-foreground">
                  {`${displayChannelName}: ${senderId}`}
                </p>
              ) : null}
              <p
                className="mt-1 text-pretty text-[13px] leading-5 text-muted-foreground"
                role={displayRequest.delivery_status === "failed" ? "alert" : undefined}
              >
                {displayRequest.delivery_status === "failed" ? t("app.pairing.deliveryFailed", {
                  defaultValue: "Couldn't send the pairing code. Check this bot's send-message permissions and gateway logs, then send it another private message to retry.",
                }) : displayRequest.delivery_status === "sending" ? t("app.pairing.deliverySending", {
                  defaultValue: "Sending a pairing code to your chat. If it doesn't arrive, send the bot another private message to retry.",
                }) : t("app.pairing.description", {
                  defaultValue: "Enter the pairing code shown in the chat.",
                })}
              </p>
            </div>
            <HoverHint content={snoozeLabel} side="bottom">
              <button
                type="button"
                aria-label={snoozeLabel}
                onClick={() => dismissRequest(displayRequest)}
                className="icon-action rounded-full p-1 text-muted-foreground transition hover:bg-muted hover:text-foreground"
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </HoverHint>
          </div>

          {deliveryBlocked ? (
            <PairingDetailsDisclosure
              summary={t("app.pairing.haveCode", { defaultValue: "Already received a code?" })}
            >
              {codeInput}
            </PairingDetailsDisclosure>
          ) : (
            <>
              <label className="mt-4 block text-[12.5px] font-medium text-foreground">
                {t("app.pairing.code", { defaultValue: "Pairing code" })}
              </label>
              {codeInput}
            </>
          )}

          {!deliveryBlocked || total > 1 || onDeny ? (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[12.5px] text-muted-foreground">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                {(matchedRequest && busyCode === matchedRequest.code) || !deliveryBlocked ? (
                  <BlurMorph
                    contentKey={
                      matchedRequest && busyCode === matchedRequest.code
                        ? `matched:${matchedRequest.code}`
                        : `expires:${expiresLabel}`
                    }
                    className="justify-start"
                  >
                    {matchedRequest && busyCode === matchedRequest.code
                      ? t("app.pairing.matched", {
                        defaultValue: "Matched {{channel}}. Connecting...",
                        channel: localizedPairingChannelLabel(matchedRequest.channel, t),
                      })
                      : expiresLabel}
                  </BlurMorph>
                ) : null}
                {total > 1 ? (
                  <span className="inline-flex shrink-0 items-center gap-1">
                    <RollingNumber
                      value={t("app.pairing.queueCount", {
                        defaultValue: "{{count}} pending",
                        count: total,
                      })}
                      numericValue={total}
                      className="shrink-0"
                    />
                    {requests.length > 1 ? (
                      <span className="inline-flex items-center gap-0.5">
                        <button
                          type="button"
                          disabled={Boolean(busyCode)}
                          aria-label={t("app.pairing.previousRequest", { defaultValue: "Previous pairing request" })}
                          onClick={() => stepRequest(-1)}
                          className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
                        >
                          <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
                        </button>
                        <span className="tabular-nums text-[11.5px]">
                          {t("app.pairing.queuePosition", {
                            defaultValue: "{{current}} / {{total}}",
                            current: displayIndex + 1,
                            total: requests.length,
                          })}
                        </span>
                        <button
                          type="button"
                          disabled={Boolean(busyCode)}
                          aria-label={t("app.pairing.nextRequest", { defaultValue: "Next pairing request" })}
                          onClick={() => stepRequest(1)}
                          className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
                        >
                          <ChevronRight className="h-3.5 w-3.5" aria-hidden />
                        </button>
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </div>
              {onDeny ? (
                confirmingDeny ? (
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      disabled={Boolean(busyCode)}
                      onClick={() => setConfirmingDeny(false)}
                      className="rounded px-1.5 py-0.5 text-[12px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                    >
                      {t("common.cancel", { defaultValue: "Cancel" })}
                    </button>
                    <button
                      type="button"
                      disabled={Boolean(busyCode)}
                      onClick={() => {
                        setValue("");
                        setConfirmingDeny(false);
                        attemptedCode.current = null;
                        onDeny(displayRequest.code);
                      }}
                      className="rounded bg-destructive/12 px-2 py-0.5 text-[12px] font-medium text-destructive transition-colors hover:bg-destructive/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                    >
                      {t("app.pairing.confirmDeny", { defaultValue: "Confirm deny" })}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={Boolean(busyCode)}
                    onClick={() => setConfirmingDeny(true)}
                    className="shrink-0 rounded px-1.5 py-0.5 text-[12.5px] font-medium text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                  >
                    {t("app.pairing.deny", { defaultValue: "Deny" })}
                  </button>
                )
              ) : null}
            </div>
          ) : null}

          <AnimatedPresencePanel open={showNoMatch}>
            {showNoMatch ? (
              <p id={noMatchId} role="alert" className="mt-2 text-[12px] leading-5 text-destructive">
                {t("app.pairing.noMatch", {
                  defaultValue: "No pending request matches this code.",
                })}
              </p>
            ) : null}
          </AnimatedPresencePanel>

          <AnimatedPresencePanel open={Boolean(error)}>
            {error ? (
              <div className="mt-2 space-y-2">
                <p id={errorId} role="alert" className="text-[12px] leading-5 text-destructive">{error}</p>
                {retryHandler ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={Boolean(busyCode)}
                    onClick={retryHandler}
                  >
                    {t("common.retry", { defaultValue: "Retry" })}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </AnimatedPresencePanel>
        </div>
      </div>
    </div>
  );
}

function PairingChannelBadge({ channel }: { channel: string }) {
  const presentation = pairingChannelPresentation(channel);
  const initials = presentation.initials;
  const color = presentation.color;
  const brandLogoUrl = presentation.logoUrl;
  const { logoUrl, onLogoError, onLogoLoad } = useLogoFallback(brandLogoUrl ? [brandLogoUrl] : undefined);

  return (
    <div
      className="mt-0.5 grid h-10 w-10 shrink-0 place-items-center overflow-hidden rounded-2xl border bg-background shadow-sm"
      style={{
        borderColor: `${color}30`,
        boxShadow: `inset 0 0 0 1px ${color}14, 0 1px 2px rgba(15,23,42,0.06)`,
      }}
      aria-hidden
    >
      {logoUrl ? (
        <img
          src={logoUrl}
          alt=""
          decoding="async"
          loading="lazy"
          className="h-6 w-6 object-contain"
          onLoad={onLogoLoad}
          onError={onLogoError}
        />
      ) : presentation ? (
        <span className="text-[11px] font-bold tracking-[-0.02em]" style={{ color }}>
          {initials}
        </span>
      ) : (
        <ShieldCheck className="h-5 w-5" style={{ color }} />
      )}
    </div>
  );
}

function PairingDetailsDisclosure({
  summary,
  children,
}: {
  summary: string;
  children: ReactNode;
}) {
  const allowed = useMotionAllowed();
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);

  const toggle = () => {
    setOpen((current) => {
      const next = !current;
      if (next || !allowed) setMounted(next);
      return next;
    });
  };

  return (
    <details open={allowed ? mounted : open} className="mt-3 text-[12.5px] text-muted-foreground">
      <summary
        onClick={(event) => {
          event.preventDefault();
          toggle();
        }}
        className="flex cursor-pointer list-none items-center gap-1.5 select-none transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden"
      >
        <ChevronDown
          aria-hidden
          className={cn(
            "h-3.5 w-3.5 shrink-0 transition-transform duration-200 motion-reduce:transition-none",
            open && "rotate-180",
          )}
        />
        <span>{summary}</span>
      </summary>
      {allowed ? (
        mounted ? (
          <motion.div
            initial={{ height: 0, opacity: 0, y: -4 }}
            animate={open ? { height: "auto", opacity: 1, y: 0 } : { height: 0, opacity: 0, y: -4 }}
            transition={{ duration: 0.22, ease: MOTION_EASE }}
            onAnimationComplete={() => {
              if (!open) setMounted(false);
            }}
            className="overflow-hidden"
          >
            {children}
          </motion.div>
        ) : null
      ) : (
        children
      )}
    </details>
  );
}

function PairingCodeSlots({
  value,
  disabled,
  matched,
  invalid,
  ariaLabel,
  ariaDescribedBy,
  onChange,
}: {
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
  const [focused, setFocused] = useState(false);
  const compact = compactPairingCode(value);
  const activeIndex = Math.min(compact.length, 7);
  const slots = Array.from({ length: 8 }, (_, index) => compact[index] ?? "");
  const celebrating = allowed && disabled && matched;

  const renderSlot = (char: string, index: number) => {
    const highlighted = focused && !disabled && index === activeIndex && !matched && !invalid;
    const slotClassName = cn(
      "relative grid h-10 w-7 place-items-center rounded-xl border",
      "bg-background/80 font-mono text-[16px] font-semibold uppercase",
      "text-foreground transition-colors duration-150",
      matched
        ? "border-emerald-500/45 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
        : invalid
          ? "border-destructive/55 bg-destructive/5 text-destructive"
          : highlighted
            ? "border-foreground/30 bg-background text-foreground"
            : char
              ? "border-border/80 bg-background text-foreground"
              : "border-border/55 bg-muted/35 text-muted-foreground",
    );

    const content = (
      <>
        {highlighted ? (
          <SegmentedHighlight
            layoutId="pairing-otp-focus"
            className="pointer-events-none absolute -inset-px rounded-xl border-[1.5px] border-foreground/75 ring-2 ring-foreground/10"
            transition={MOTION_SPRINGS.snappy}
          />
        ) : null}
        {allowed ? (
          <AnimatePresence mode="popLayout" initial={false}>
            {char ? (
              <motion.span
                key={`char-${char}`}
                initial={{ opacity: 0, scale: 0.65, y: 3, filter: "blur(2px)" }}
                animate={{ opacity: 1, scale: 1, y: 0, filter: "blur(0px)" }}
                exit={{ opacity: 0, scale: 0.65, filter: "blur(2px)" }}
                transition={MOTION_SPRINGS.snappy}
              >
                {char}
              </motion.span>
            ) : highlighted ? (
              <motion.span
                key="caret"
                aria-hidden
                initial={{ opacity: 0 }}
                animate={{ opacity: [1, 1, 0, 0] }}
                exit={{ opacity: 0 }}
                transition={{
                  duration: 1.05,
                  repeat: Infinity,
                  times: [0, 0.45, 0.5, 0.95],
                  ease: "linear",
                }}
                className="pointer-events-none h-4 w-[1.5px] rounded-full bg-foreground/75"
              />
            ) : (
              <motion.span key="empty" className="select-none">
                {" "}
              </motion.span>
            )}
          </AnimatePresence>
        ) : (
          char || (highlighted ? (
            <span aria-hidden className="pointer-events-none h-4 w-[1.5px] rounded-full bg-foreground/75" />
          ) : " ")
        )}
      </>
    );

    if (!allowed) {
      return (
        <div key={index} className={slotClassName}>
          {content}
        </div>
      );
    }

    return (
      <motion.div
        key={index}
        className={slotClassName}
        animate={celebrating
          ? { scale: [1, 1.07, 1], opacity: [1, 0.78, 1] }
          : { scale: 1, opacity: 1 }}
        transition={celebrating
          ? {
            duration: 0.55,
            delay: index * 0.035,
            ease: MOTION_EASE,
            repeat: Infinity,
            repeatDelay: 0.45,
          }
          : MOTION_SPRINGS.snappy}
      >
        {content}
      </motion.div>
    );
  };

  return (
    <div
      className={cn(
        "relative mt-2 rounded-2xl border border-transparent p-1",
        "transition duration-150",
        focused && !disabled ? "border-ring/20 bg-muted/35" : "bg-transparent",
      )}
      onClick={() => inputRef.current?.focus()}
    >
      <input
        ref={inputRef}
        value={value}
        aria-label={ariaLabel}
        aria-invalid={invalid || undefined}
        aria-describedby={ariaDescribedBy}
        inputMode="text"
        autoCapitalize="characters"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        maxLength={9}
        disabled={disabled}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={(event) => onChange(event.target.value)}
        className="absolute inset-0 z-10 h-full w-full cursor-text opacity-0 disabled:cursor-default"
      />
      <LayoutGroup id={layoutGroupId}>
        <ShakeBox trigger={invalid ? `invalid-${value}` : false}>
          <div className="pointer-events-none flex items-center gap-1.5">
            {slots.slice(0, 4).map((char, index) => renderSlot(char, index))}
            <div className="mx-0.5 h-px w-2.5 rounded-full bg-muted-foreground/35" />
            {slots.slice(4).map((char, index) => renderSlot(char, index + 4))}
          </div>
        </ShakeBox>
      </LayoutGroup>
    </div>
  );
}

function compactPairingCode(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toUpperCase();
}

function formatPairingCodeInput(raw: string): string {
  const compact = compactPairingCode(raw);
  if (compact.length <= 4) return compact;
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

function normalizePairingCode(raw: string): string {
  return formatPairingCodeInput(raw);
}

function pairingChannelKey(channel: string): string {
  const raw = channel.trim().toLowerCase();
  if (!raw) return "";
  return raw.split(/[.:]/)[0] ?? raw;
}

function localizedPairingChannelLabel(
  channel: string,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const key = pairingChannelKey(channel);
  const fallback = pairingChannelPresentation(channel).label;
  return key ? channelTranslator(t, key)("displayName", fallback) : fallback;
}

function pairingChannelPresentation(channel: string) {
  const key = pairingChannelKey(channel);
  const plugin = channelUiPresentation(key);
  return {
    label: plugin?.displayName ?? channel,
    initials: plugin?.initials ?? channel.slice(0, 2).toUpperCase(),
    color: plugin?.color ?? "#10B981",
    logoUrl: plugin?.logoUrl,
  };
}

function formatPairingExpiryLabel(
  seconds: number | null | undefined,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (seconds == null) {
    return t("app.pairing.expiresInline", {
      defaultValue: "Code expires {{expires}}.",
      expires: t("app.pairing.expiresSoon", { defaultValue: "soon" }),
    });
  }
  if (seconds <= 0) {
    return t("app.pairing.codeExpired", { defaultValue: "Pairing code expired." });
  }
  const expires = seconds < 60
    ? t("app.pairing.expiresSeconds", { defaultValue: "{{count}}s", count: seconds })
    : t("app.pairing.expiresMinutes", { defaultValue: "{{count}} min", count: Math.ceil(seconds / 60) });
  return t("app.pairing.expiresInline", {
    defaultValue: "Code expires {{expires}}.",
    expires,
  });
}
