import {
  ModelSpeedControl, ThinkingPicker, ThinkingSummary, thinkingOptions, type ModelOptionsControlProps,
} from "@/components/thread/ModelOptionsControl";
import { formatModelContextWindow } from "@/lib/model-context-format";
import { Check, ModelsIcon } from "@/icons";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { useTranslation } from "react-i18next";

import {
  fadingPanelListClassName,
  floatingItemClassName,
  floatingItemFocusClassName,
  useFloatingListEnd,
} from "@/components/ui/floating-surface";
import { LayoutGroup } from "motion/react";
import { MOTION_EASE } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { useOverlayEscapeFocus } from "@/hooks/useOverlayEscapeFocus";
import { inferProviderFromModelName, providerBrand, providerLogoSurface } from "@/lib/provider-brand";
import { cn } from "@/lib/utils";

const pickerWidthClassName = "w-[min(18rem,calc(100vw-2rem))]";
const optionsWidthClassName = "w-[min(19.125rem,calc(100vw-1rem))]";
const LONG_PRESS_MS = 400;
const PRESS_SLOP_PX = 8;
const PILL_GAP_PX = 4;
const PILL_OFFSETS = [-2, -1, 0, 1, 2] as const;
const HANDOFF_THRESHOLD = 0.56;
const DOCK_MAX_SCALE = 1.08;
const DOCK_RADIUS = 1.5;
const SETTLE_MS = 200;

interface PresetGesture {
  active: boolean;
  baseIndex: number;
  latestY: number;
  pointerId: number;
  startY: number;
  step: number;
  target: HTMLElement;
  timer: ReturnType<typeof setTimeout> | null;
}

interface PresetMotion {
  index: number;
  remainder: number;
  settling: boolean;
}

function wrapIndex(index: number, length: number): number {
  return ((index % length) + length) % length;
}

function dockScale(distanceFromFocus: number): number {
  const distance = Math.abs(distanceFromFocus);
  if (distance >= DOCK_RADIUS) return 1;
  const influence = (1 + Math.cos(Math.PI * distance / DOCK_RADIUS)) / 2;
  return 1 + (DOCK_MAX_SCALE - 1) * influence;
}

function stepWithHysteresis(raw: number, current: number): number {
  let next = current;
  while (raw > next + HANDOFF_THRESHOLD) next += 1;
  while (raw < next - HANDOFF_THRESHOLD) next -= 1;
  return next;
}

function preventTouchScroll(event: TouchEvent) {
  if (event.cancelable) event.preventDefault();
}

function compactModelName(model?: string | null): string | null {
  const value = model?.trim();
  if (!value) return null;
  return value.split("/").at(-1) || value;
}

export interface ModelPresetOption {
  name: string;
  description?: string;
  contextWindowTokens?: number;
  reasoningEffort?: string | null;
  model?: string | null;
  provider?: string | null;
}

interface ModelPresetBadgeProps {
  label: string;
  disabled?: boolean;
  modelDetail?: string | null;
  modelPreset?: string | null;
  modelPresets?: ModelPresetOption[];
  onPresetChange?: (name: string) => void;
  modelOptionsControl?: ModelOptionsControlProps;
  onMenuOpenChange?: (open: boolean) => void;
  onManageModels?: () => void;
  onRequestComposerFocus?: () => void;
  provider?: string | null;
  providerLabel?: string | null;
  needsSetup?: boolean;
  setupAttempt?: number;
  isHero: boolean;
  compactMeta?: boolean;
  iconOnly?: boolean;
  onClick?: () => void;
}

export function ModelPresetBadge({
  label,
  disabled,
  modelDetail,
  modelPreset,
  modelPresets = [],
  onPresetChange,
  modelOptionsControl,
  onMenuOpenChange,
  onManageModels,
  onRequestComposerFocus,
  provider,
  providerLabel,
  needsSetup = false,
  setupAttempt = 0,
  isHero,
  compactMeta = false,
  iconOnly = false,
  onClick,
}: ModelPresetBadgeProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  useEffect(() => { onMenuOpenChange?.(open); }, [onMenuOpenChange, open]);
  const [motion, setMotion] = useState<PresetMotion | null>(null);
  const [motionWidth, setMotionWidth] = useState<number | null>(null);
  const gestureRef = useRef<PresetGesture | null>(null);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const escapeFocus = useOverlayEscapeFocus();
  const pickerRef = useRef<HTMLDivElement>(null);
  const listEnd = useFloatingListEnd();
  const focusAfterClose = useRef<"composer" | "management" | null>(null);
  const activeName = modelPreset?.trim() || "";
  const listedIndex = modelPresets.findIndex((preset) => preset.name === activeName);
  const activePreset: ModelPresetOption = {
    ...(listedIndex >= 0 ? modelPresets[listedIndex] : undefined),
    name: activeName,
    model: modelDetail ?? modelPresets[listedIndex]?.model,
    provider: provider || modelPresets[listedIndex]?.provider,
  };
  const options = modelOptionsControl?.data ?? null;
  const effort = thinkingOptions(options);
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const thinkingId = useId();
  const showThinking = thinkingOpen && effort?.editable;
  const tooltipParts = needsSetup ? [label] : [...new Set([
    label,
    modelDetail,
    providerLabel,
    [
      activePreset.contextWindowTokens ? formatModelContextWindow(activePreset.contextWindowTokens) : null,
      effort?.selected ?? activePreset.reasoningEffort,
    ].filter(Boolean).join("  "),
  ].filter((part): part is string => Boolean(part)))];
  const presets = !activeName
    ? modelPresets
    : listedIndex < 0
      ? [activePreset, ...modelPresets]
      : modelPresets.map((preset, index) => index === listedIndex ? activePreset : preset);
  const opensSetup = Boolean(onClick);
  const canSwitch = !opensSetup && Boolean(onPresetChange) && activeName !== "" && presets.length > 1;
  const canOpenPicker = !opensSetup && (canSwitch || Boolean(onManageModels) || Boolean(modelOptionsControl?.data));
  const showsSpeedControl = Boolean(options?.capability.codex_fast_mode);
  const pickerPresets = activeName && onPresetChange ? presets : [activePreset];
  const currentIndex = Math.max(0, presets.findIndex((preset) => preset.name === activeName));
  const pillHeight = compactMeta ? 28 : isHero ? 32 : 36;
  const pillStride = pillHeight + PILL_GAP_PX;
  const switchModelLabel = t("thread.composer.switchModel", {
    defaultValue: "Switch model for this chat",
  });

  const selectPreset = (name: string, restoreComposerFocus = true) => {
    if (open) {
      if (restoreComposerFocus) focusAfterClose.current = "composer";
    } else if (restoreComposerFocus) {
      requestAnimationFrame(() => onRequestComposerFocus?.());
    }
    setOpen(false);
    if (name !== activeName) onPresetChange?.(name);
  };

  const openModelSettings = () => {
    focusAfterClose.current = "management";
    setOpen(false);
    onManageModels?.();
  };

  const clearSuppressClick = () => {
    if (suppressClickTimerRef.current !== null) {
      clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    suppressClickRef.current = false;
  };

  const suppressNextClick = () => {
    clearSuppressClick();
    suppressClickRef.current = true;
    // A synthesized click follows pointerup before the next task, but dragging off the pill can omit it.
    suppressClickTimerRef.current = setTimeout(() => {
      suppressClickTimerRef.current = null;
      suppressClickRef.current = false;
    }, 0);
  };

  const clearGesture = () => {
    const gesture = gestureRef.current;
    if (gesture?.timer) clearTimeout(gesture.timer);
    if (gesture?.active) gesture.target.removeEventListener("touchmove", preventTouchScroll);
    gestureRef.current = null;
  };

  const clearMotion = () => {
    setMotion(null);
    setMotionWidth(null);
  };

  useEffect(() => {
    if (!canSwitch) {
      clearGesture();
      clearMotion();
    }
    return () => {
      clearGesture();
      clearSuppressClick();
    };
  }, [canSwitch]);

  useEffect(() => {
    if (!motion?.settling) return;
    const timer = setTimeout(clearMotion, SETTLE_MS + 80);
    return () => clearTimeout(timer);
  }, [motion?.settling]);

  const updateMotion = (gesture: PresetGesture, clientY: number) => {
    const raw = -(clientY - gesture.startY) / pillStride;
    gesture.step = stepWithHysteresis(raw, gesture.step);
    setMotion({
      index: gesture.baseIndex + gesture.step,
      remainder: raw - gesture.step,
      settling: false,
    });
  };

  const handlePointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    clearSuppressClick();
    if (!canSwitch || gestureRef.current || motion) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const gesture: PresetGesture = {
      active: false,
      baseIndex: currentIndex,
      latestY: event.clientY,
      pointerId: event.pointerId,
      startY: event.clientY,
      step: 0,
      target: event.currentTarget,
      timer: null,
    };
    gesture.timer = setTimeout(() => {
      if (gestureRef.current !== gesture) return;
      gesture.active = true;
      setMotionWidth(Math.round(gesture.target.getBoundingClientRect().width) || null);
      updateMotion(gesture, gesture.latestY);
      gesture.target.addEventListener("touchmove", preventTouchScroll, { passive: false });
      try {
        gesture.target.setPointerCapture(gesture.pointerId);
      } catch {
        // The pointer may already have ended.
      }
    }, LONG_PRESS_MS);
    gestureRef.current = gesture;
  };

  const handlePointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    gesture.latestY = event.clientY;
    if (!gesture.active) {
      if (Math.abs(event.clientY - gesture.startY) > PRESS_SLOP_PX) clearGesture();
      return;
    }
    event.preventDefault();
    updateMotion(gesture, event.clientY);
  };

  const finishGesture = (event: PointerEvent<HTMLButtonElement>, commit: boolean) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    clearGesture();
    if (event.currentTarget.hasPointerCapture?.(gesture.pointerId)) {
      event.currentTarget.releasePointerCapture?.(gesture.pointerId);
    }
    if (!commit || !gesture.active) {
      clearMotion();
      return;
    }
    suppressNextClick();
    const selected = presets[wrapIndex(gesture.baseIndex + gesture.step, presets.length)];
    setMotion((current) => current && { ...current, remainder: 0, settling: true });
    if (selected && selected.name !== activeName) selectPreset(selected.name);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    clearSuppressClick();
    if (!canSwitch || open) return;
    const targetByKey: Record<string, number> = {
      ArrowUp: currentIndex - 1,
      ArrowDown: currentIndex + 1,
      Home: 0,
      End: presets.length - 1,
    };
    const target = targetByKey[event.key];
    if (target === undefined) return;
    event.preventDefault();
    const next = presets[wrapIndex(target, presets.length)];
    if (next?.name !== activeName) selectPreset(next.name, false);
  };

  const pill = (
    <PresetPill
      key={needsSetup ? setupAttempt : undefined}
      label={label}
      modelDetail={modelDetail}
      provider={provider}
      needsSetup={needsSetup}
      isHero={isHero}
      compactMeta={compactMeta}
      iconOnly={iconOnly}
    />
  );

  const Container = opensSetup ? "button" : "span";
  const badge = !canOpenPicker ? (
    <TooltipTrigger asChild>
      <Container
        data-setup-feedback={needsSetup && setupAttempt > 0 || undefined}
        aria-label={label}
        tabIndex={opensSetup ? undefined : 0}
        type={opensSetup ? "button" : undefined}
        disabled={opensSetup ? disabled : undefined}
        onClick={opensSetup ? onClick : undefined}
        className={cn(
          "thread-composer-model-badge group inline-flex w-fit min-w-0 max-w-[min(18rem,44vw)] appearance-none border-0 bg-transparent p-0 shadow-none focus-visible:outline-none",
          opensSetup && "cursor-pointer",
          compactMeta ? "touch-target h-7 max-w-[9rem]" : isHero ? "h-8" : "h-9",
        )}
      >
        {pill}
      </Container>
    </TooltipTrigger>
  ) : (
    <Popover open={open} onOpenChange={(next) => {
      if (next) {
        focusAfterClose.current = null;
        setThinkingOpen(false);
      }
      setOpen(next);
    }}>
      <PopoverTrigger asChild>
        <TooltipTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            data-switching={motion ? "true" : undefined}
            aria-label={label}
            aria-expanded={open}
            {...escapeFocus.triggerProps}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerLeave={(event) => {
              const gesture = gestureRef.current;
              if (gesture && gesture.pointerId === event.pointerId && !gesture.active) clearGesture();
            }}
            onPointerUp={(event) => finishGesture(event, true)}
            onPointerCancel={(event) => finishGesture(event, false)}
            onLostPointerCapture={(event) => finishGesture(event, false)}
            onContextMenu={(event) => {
              if (gestureRef.current?.active) event.preventDefault();
            }}
            onDragStart={(event) => event.preventDefault()}
            onKeyDown={handleKeyDown}
            onClickCapture={(event) => {
              if (!suppressClickRef.current) return;
              clearSuppressClick();
              event.preventDefault();
              event.stopPropagation();
            }}
            style={{
              touchAction: "manipulation",
              width: motionWidth ? `${motionWidth}px` : undefined,
            }}
            className={cn(
              "thread-composer-model-badge group relative inline-flex w-fit min-w-0 max-w-[min(18rem,44vw)] cursor-pointer appearance-none border-0 bg-transparent p-0 shadow-none focus-visible:outline-none",
              motion && "z-10 cursor-grabbing",
              canSwitch && !motion && "cursor-grab",
              compactMeta ? "touch-target h-7 max-w-[9rem]" : isHero ? "h-8" : "h-9",
            )}
          >
            {motion ? (
              <>
                <span data-testid="composer-model-pill-layout" className="invisible inline-flex h-full shrink-0" aria-hidden>
                  {pill}
                </span>
                <span
                  data-testid="composer-model-pill-viewport"
                  className={cn(
                    "composer-model-pill-viewport pointer-events-none absolute -left-2 right-0 overflow-hidden bg-transparent",
                    isHero ? "-bottom-2.5 -top-2.5" : "-bottom-3 -top-3",
                  )}
                  aria-hidden
                >
                  <span
                    data-testid="composer-model-pill-track"
                    data-settling={motion.settling ? "true" : undefined}
                    className="composer-model-pill-track ml-auto flex w-[calc(100%-0.5rem)] flex-col items-end gap-1 will-change-transform"
                    onTransitionEnd={(event) => {
                      if (motion.settling && event.currentTarget === event.target) clearMotion();
                    }}
                    style={{
                      paddingTop: isHero ? "10px" : "12px",
                      transform: `translate3d(0, ${-pillStride * (2 + motion.remainder)}px, 0)`,
                    }}
                  >
                    {PILL_OFFSETS.map((offset) => {
                      const preset = presets[wrapIndex(motion.index + offset, presets.length)];
                      return (
                        <PresetPill
                          key={motion.index + offset}
                          label={preset.name}
                          modelDetail={preset.model}
                          provider={preset.provider}
                          isHero={isHero}
                          compactMeta={compactMeta}
                          offset={offset}
                          scale={motion.settling ? 1 : dockScale(offset - motion.remainder)}
                        />
                      );
                    })}
                  </span>
                </span>
              </>
            ) : pill}
          </button>
        </TooltipTrigger>
      </PopoverTrigger>
      <PopoverContent
        ref={pickerRef}
        align="end"
        side="top"
        sideOffset={10}
        collisionPadding={effort || showsSpeedControl ? 8 : 12}
        role="dialog"
        aria-label={switchModelLabel}
        onEscapeKeyDown={(event) => {
          if (showThinking) {
            event.preventDefault();
            setThinkingOpen(false);
          } else escapeFocus.contentProps.onEscapeKeyDown();
        }}
        onCloseAutoFocus={(event) => {
          // The previous Radix focus scope can restore focus after a new picker mounts.
          if (pickerRef.current) {
            event.preventDefault();
            return;
          }
          if (focusAfterClose.current === "management") event.preventDefault();
          else if (focusAfterClose.current === "composer" && onRequestComposerFocus) {
            event.preventDefault();
            onRequestComposerFocus();
          }
          escapeFocus.contentProps.onCloseAutoFocus(event);
          focusAfterClose.current = null;
        }}
        onOpenAutoFocus={(event) => event.preventDefault()}
        className={cn(
          effort || showsSpeedControl ? optionsWidthClassName : pickerWidthClassName,
          "flex max-h-[var(--radix-popover-content-available-height)] flex-col overflow-y-auto",
        )}
      >
        <LayoutGroup id={thinkingId}>
          {showThinking && options && modelOptionsControl ? (
            <ThinkingPicker options={effort} onBack={() => setThinkingOpen(false)}
              onSelect={(reasoning_effort) => modelOptionsControl.onChange({ ...options.value, reasoning_effort })} />
          ) : (
            <div
              role="listbox"
              aria-label={switchModelLabel}
              onKeyDown={(event) => {
                const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]'));
                const index = items.indexOf(document.activeElement as HTMLButtonElement);
                const targets: Record<string, number> = {
                  ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: items.length - 1,
                };
                const target = targets[event.key];
                if (target === undefined || items.length === 0) return;
                event.preventDefault();
                items[wrapIndex(target, items.length)].focus();
              }}
              className={cn(fadingPanelListClassName, "min-h-11 max-h-[17.5rem] scroll-pb-4 space-y-0 pt-1")}
            >
              {pickerPresets.map((preset) => {
                const selected = preset.name === activeName;
                return <PresetOption key={preset.name} preset={preset} label={preset.name || label}
                  selected={selected} effort={selected ? effort : null}
                  onSelect={selected && effort?.editable
                    ? () => setThinkingOpen(true)
                    : selected && effort?.pending
                      ? () => {}
                      : selected && effort?.failed && effort.retry
                        ? () => effort.retry?.()
                        : selectPreset} />;
              })}
              <div ref={listEnd} aria-hidden="true" className="h-1" />
            </div>
          )}
        </LayoutGroup>
        {!showThinking && effort?.failed && effort.retry && (
          <div className="mt-1 flex shrink-0 items-center justify-between gap-2 border-t border-border/55 px-2.5 pt-1.5 text-xs text-destructive">
            <span role="alert" className="min-w-0 truncate">{t("settings.models.catalogUnavailable")}</span>
            <button
              type="button"
              onClick={effort.retry}
              className={cn(
                floatingItemClassName,
                floatingItemFocusClassName,
                "shrink-0 rounded-md px-2 py-1 text-xs font-medium text-foreground hover:bg-muted/70",
              )}
            >
              {t("common.retry")}
            </button>
          </div>
        )}
        {!showThinking && (onManageModels || showsSpeedControl) && (
          <div className="model-options-row mt-1 flex shrink-0 items-center border-t border-border/55 pt-1">
            {onManageModels && (
              <button type="button" onClick={openModelSettings} className={cn(
                floatingItemClassName,
                floatingItemFocusClassName,
                "flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm font-medium text-muted-foreground hover:text-foreground max-sm:min-h-11",
              )}>
                <ModelsIcon className="size-4 shrink-0" />
                <span>{t("thread.composer.manageModels")}</span>
              </button>
            )}
            {modelOptionsControl && <ModelSpeedControl {...modelOptionsControl} />}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );

  return (
    <TooltipProvider>
      <Tooltip open={tooltipParts.length > 1 && tooltipOpen && !open && !motion} onOpenChange={setTooltipOpen}>
        {badge}
        <TooltipContent side="top" className="max-w-[min(24rem,calc(100vw-2rem))] space-y-1 break-words">
          {tooltipParts.map((part, index) => <p key={part} className={index === 0 ? "font-medium" : "whitespace-pre-wrap text-xs text-muted-foreground"}>{part}{index < tooltipParts.length - 1 ? " " : ""}</p>)}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function PresetOption({
  preset,
  label,
  selected,
  effort,
  onSelect,
}: {
  preset: ModelPresetOption;
  effort: ReturnType<typeof thinkingOptions>;
  label: string;
  selected: boolean;
  onSelect: (name: string) => void;
}) {
  const detail = compactModelName(preset.model);
  const summaryId = useId();
  const descriptionId = useId();
  const hasDescription = Boolean(preset.description?.trim());
  const describedBy = [hasDescription && descriptionId, effort && summaryId].filter(Boolean).join(" ");
  const row = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = row.current;
    if (!selected || !button) return;
    button.focus();
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === button) button.scrollIntoView?.({ block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [selected]);
  return (
    <button
      ref={row}
      type="button"
      role="option"
      aria-label={label}
      aria-selected={selected}
      aria-busy={effort?.pending || undefined}
      aria-haspopup={effort?.editable ? "menu" : undefined}
      aria-describedby={describedBy || undefined}
      onKeyDown={(event) => {
        if (!effort?.editable) return;
        const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
        if (event.key !== (rtl ? "ArrowLeft" : "ArrowRight")) return;
        event.preventDefault();
        onSelect(preset.name);
      }}
      onClick={() => onSelect(preset.name)}
      className={cn(
        floatingItemClassName,
        floatingItemFocusClassName,
        "group flex min-h-9 w-full cursor-pointer gap-2.5 px-2.5 py-1.5 text-left hover:bg-muted/55 max-sm:min-h-11",
        selected && "bg-muted/55 text-foreground",
      )}
    >
      <PresetProviderIcon
        label={label}
        modelDetail={detail}
        provider={preset.provider}
        isHero={false}
      />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-1.5 overflow-hidden whitespace-nowrap max-sm:flex-col max-sm:items-start max-sm:gap-0.5 max-sm:whitespace-normal">
          <span className="shrink-0 text-[13px] font-medium text-foreground max-sm:max-w-full max-sm:break-words">{label}</span>
          {detail && detail !== label ? (
            <span className="truncate text-[12px] text-muted-foreground">{detail}</span>
          ) : null}
        </span>
        {hasDescription ? (
          <span id={descriptionId} className="mt-0.5 line-clamp-2 whitespace-pre-wrap break-words text-[12px] leading-4 text-muted-foreground">
            {preset.description}
          </span>
        ) : null}
      </span>
      {effort ? <span id={summaryId} className="min-w-0"><ThinkingSummary options={effort} /></span>
        : selected && <Check className="h-4 w-4 shrink-0 text-foreground/80" aria-hidden />}
    </button>
  );
}

function PresetPill({
  label,
  modelDetail,
  provider,
  needsSetup = false,
  isHero,
  compactMeta = false,
  iconOnly = false,
  offset,
  scale,
}: {
  label: string;
  modelDetail?: string | null;
  provider?: string | null;
  needsSetup?: boolean;
  isHero: boolean;
  compactMeta?: boolean;
  iconOnly?: boolean;
  offset?: number;
  scale?: number;
}) {
  const showLabel = !iconOnly || needsSetup;
  const labelRef = useRef<HTMLSpanElement | null>(null);
  const motionAllowed = useMotionAllowed();
  const prevLabelRef = useRef(label);
  useEffect(() => {
    const prev = prevLabelRef.current;
    prevLabelRef.current = label;
    if (prev === label || !motionAllowed || offset !== undefined || needsSetup) return;
    const node = labelRef.current;
    if (!node || typeof node.animate !== "function") return;
    const animation = node.animate(
      [
        { opacity: 0, filter: "blur(2px)" },
        { opacity: 1, filter: "blur(0px)" },
      ],
      { duration: 160, easing: `cubic-bezier(${MOTION_EASE.join(", ")})` },
    );
    return () => {
      animation.cancel();
    };
  }, [label, motionAllowed, needsSetup, offset]);
  const inferredProvider = needsSetup
    ? null
    : provider || inferProviderFromModelName(modelDetail || label);

  useLayoutEffect(() => {
    const node = labelRef.current;
    if (!node) return;
    const update = () => node.toggleAttribute("data-overflow", node.scrollWidth > node.clientWidth + 1);
    if (typeof ResizeObserver === "undefined") { update(); return; }
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [label, showLabel]);

  return (
    <span
      data-needs-setup={needsSetup ? "true" : undefined}
      data-preset-offset={offset}
      className={cn(
        "composer-model-badge composer-model-pill inline-flex h-full max-w-full min-w-0 shrink-0 items-center rounded-full font-medium text-foreground/70",
        "w-fit",
        "transition-[color,background-color,border-color,transform] duration-150 ease-out group-focus-visible:ring-2 group-focus-visible:ring-ring/45",
        compactMeta
          ? cn(
              "border border-transparent bg-transparent bg-clip-padding text-[12px] hover:bg-foreground/[0.04]",
              iconOnly && !needsSetup ? "justify-center px-1.5" : needsSetup ? "px-2.5" : "gap-1.5 ps-[5px] pe-[9px]",
            )
          : cn(
              "glass-control border bg-clip-padding",
              isHero
                ? cn("gap-1.5 text-[12px]", needsSetup ? "px-3.5" : "ps-[7px] pe-[11px]")
                : cn("gap-1.5 text-[12.5px]", needsSetup ? "px-4" : "ps-[9px] pe-[13px]"),
            ),
        needsSetup && "composer-model-pill-setup",
        offset !== undefined && "composer-model-pill-dock",
      )}
      style={scale === undefined ? undefined : {
        height: `${compactMeta ? 28 : isHero ? 32 : 36}px`,
        transform: `scale(${scale.toFixed(4)})`,
        zIndex: Math.round(scale * 100),
      }}
    >
      {!needsSetup ? (
        <PresetProviderIcon
          label={label}
          modelDetail={modelDetail}
          provider={inferredProvider}
          testId={`composer-model-logo${inferredProvider ? `-${inferredProvider}` : ""}`}
          isHero={isHero || compactMeta}
        />
      ) : null}
      {showLabel ? (
        <span
          ref={labelRef}
          data-optical-center={!needsSetup ? "true" : undefined}
          className="thread-composer-model-label min-w-0 overflow-hidden whitespace-nowrap text-center leading-[1.25]"
        >
          {needsSetup ? <SetupPromptLabel label={label} /> : label}
        </span>
      ) : null}
    </span>
  );
}

function SetupPromptLabel({ label }: { label: string }) {
  const separator = label.indexOf(" ");
  if (separator < 0) {
    return <span className="text-foreground/80">{label}</span>;
  }

  return (
    <span data-testid="composer-model-setup-label">
      <span className="text-muted-foreground/90 transition-colors duration-150 group-hover:text-muted-foreground motion-reduce:transition-none">
        {label.slice(0, separator)}
      </span>
      {" "}
      <span className="text-foreground/80 transition-colors duration-150 group-hover:text-foreground/90 motion-reduce:transition-none">
        {label.slice(separator + 1)}
      </span>
    </span>
  );
}

export function PresetProviderIcon({
  label,
  modelDetail,
  provider,
  testId,
  isHero,
}: {
  label: string;
  modelDetail?: string | null;
  provider?: string | null;
  testId?: string;
  isHero: boolean;
}) {
  const inferredProvider = provider || inferProviderFromModelName(modelDetail || label);
  const brand = providerBrand(inferredProvider);
  const { logoUrl, logoLoaded, onLogoError, onLogoLoad } = useLogoFallback(brand?.logoUrls);
  const surface = providerLogoSurface(brand, logoUrl);
  const isDirectGlyph = surface === "monochrome" || surface === "mark";
  return (
    <span
      data-testid={testId}
      data-logo-surface={logoUrl ? surface : undefined}
      className={cn(
        "grid h-4 w-4 shrink-0 place-items-center overflow-hidden",
        (!logoUrl || !logoLoaded || !isDirectGlyph) && "rounded-full",
        logoUrl && (logoLoaded
          ? surface === "plate"
            ? "bg-white/95 ring-1 ring-inset ring-foreground/[0.10] dark:bg-white/90 dark:ring-white/20"
            : surface === "tile"
              ? "bg-transparent ring-1 ring-inset ring-foreground/[0.12] dark:ring-white/[0.16]"
              : "bg-transparent"
          : "bg-muted"),
      )}
      aria-hidden
    >
      <span
        className={cn(
          "col-start-1 row-start-1 grid h-full w-full place-items-center rounded-full text-[7.5px] text-white transition-opacity duration-150",
          logoLoaded ? "opacity-0" : "opacity-100",
        )}
        style={brand ? { backgroundColor: brand.color } : undefined}
      >
        {brand ? brand.initials.slice(0, 2) : <ModelsIcon className="h-3 w-3 text-muted-foreground/65" />}
      </span>
      {logoUrl ? (
        <img
          src={logoUrl}
          alt=""
          draggable={false}
          decoding="async"
          loading="lazy"
          referrerPolicy="no-referrer"
          className={cn(
            "col-start-1 row-start-1 transition-[opacity,filter] duration-150",
            surface === "tile"
              ? "h-full w-full object-cover"
              : isDirectGlyph
                ? cn("object-contain", isHero ? "h-3.5 w-3.5" : "h-[15px] w-[15px]")
                : "h-3 w-3 rounded-full object-contain",
            logoLoaded
              ? surface === "monochrome"
                ? "opacity-[0.72] group-hover:opacity-90 group-aria-expanded:opacity-90 group-aria-selected:opacity-90 dark:invert dark:opacity-[0.82] dark:group-hover:opacity-95 dark:group-aria-expanded:opacity-95 dark:group-aria-selected:opacity-95"
                : "opacity-100"
              : "opacity-0",
          )}
          onLoad={onLogoLoad}
          onError={onLogoError}
        />
      ) : null}
    </span>
  );
}
