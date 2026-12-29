import { LayoutGroup, m } from "motion/react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { useWorkspaceCommand } from "@/hooks/useWorkspaceCommand";
import { ArrowLeft, Check, ChevronRight, CircleAlert, ModelsIcon } from "@/icons";
import { fadingPanelListClassName, floatingItemClassName, floatingItemFocusClassName, useFloatingListEnd } from "@/components/ui/floating-surface";
import { MOTION_EASE, MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { useOverlayEscapeFocus } from "@/hooks/useOverlayEscapeFocus";
import { formatModelContextWindow } from "@/lib/model-context-format";
import { inferProviderFromModelName, providerBrand, providerLogoSurface } from "@/lib/provider-brand";
import { cn } from "@/lib/utils";
import { onNextFrame } from "./useComposerSizing";
import { CodexSpeedControl } from "@/components/ui/codex-speed-control";
import { LoadingRing } from "@/components/ui/loading-ring";
import type { ModelOptionsCapability, SessionModelOptions } from "@/lib/types";
import { navigatePicker } from "./picker-navigation";
import "./model-options-control.css";
interface ModelOptionsControlProps {
  data: { value: SessionModelOptions; capability: ModelOptionsCapability; efforts: string[]; effortsPending: boolean; effortsFailed?: boolean; onRetryEfforts?: () => void } | null;
  onChange: (value: SessionModelOptions) => void;
}
export interface ModelPresetOption {
  name: string; contextWindowTokens?: number; reasoningEffort?: string | null;
  model?: string | null; provider?: string | null; providerMissing?: boolean;
}
interface PillIdentity { label: string; modelDetail?: string | null; provider?: string | null; isHero: boolean; }
interface ModelPresetBadgeProps extends PillIdentity {
  disabled?: boolean; modelPreset?: string | null; modelPresets?: ModelPresetOption[];
  onPresetChange?: (name: string) => void; modelOptionsControl?: ModelOptionsControlProps;
  onMenuOpenChange?: (open: boolean) => void; onManageModels?: () => void; onRequestComposerFocus?: () => void;
  providerLabel?: string | null; needsSetup?: boolean; setupAttempt?: number;
  compactMeta?: boolean; iconOnly?: boolean; onClick?: () => void;
}
interface PresetGesture {
  // A frozen width (even 0px) distinguishes a long press from a pending one.
  width?: number; baseIndex: number; latestY: number; pointerId: number; startY: number;
  step: number; target: HTMLElement; timer?: ReturnType<typeof setTimeout>;
}
const thinking = "thread.composer.modelOptions.thinking";
const levels = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const modes = new Set(["auto", "ultra", "persistent"]);
const menuItem = cn(floatingItemClassName, floatingItemFocusClassName);
const LONG_PRESS_MS = 400, PRESS_SLOP_PX = 8, PILL_GAP_PX = 4, HANDOFF_THRESHOLD = 0.56, DOCK_MAX_SCALE = 1.08, DOCK_RADIUS = 1.5, SETTLE_MS = 200;
const PILL_OFFSETS = [-2, -1, 0, 1, 2];
const pillHeight = (compact: boolean, hero: boolean) => compact ? 28 : hero ? 32 : 36;
const preventTouchScroll = (event: TouchEvent) => { if (event.cancelable) event.preventDefault(); };
const dockScale = (distance: number) => Math.abs(distance) >= DOCK_RADIUS ? 1 : 1 + (DOCK_MAX_SCALE - 1) * (1 + Math.cos(Math.PI * Math.abs(distance) / DOCK_RADIUS)) / 2;
function thinkingOptions(data: ModelOptionsControlProps["data"]) {
  if (!data) return null;
  const preset = data.capability.reasoning_effort.default, selected = data.value.reasoning_effort ?? preset;
  const values = new Set(data.efforts);
  if (preset) values.add(preset);
  if (selected) values.add(selected);
  const pending = data.effortsPending && (!values.size || [...values].some(v => !data.efforts.includes(v)));
  const failed = Boolean(data.effortsFailed) && !pending && !data.efforts.length;
  if (!values.size && !pending && !failed) return null;
  const scale = levels.filter(level => data.efforts.includes(level));
  const others: (string | null)[] = [...values].filter(value => !scale.includes(value));
  if (preset === null && values.size > 0) others.push(null);
  return { selected, scale, others, pending, failed, retry: data.onRetryEfforts, editable: !pending && scale.length + others.length > 1 };
}
type ThinkingOptions = NonNullable<ReturnType<typeof thinkingOptions>>;
function useThinkingName({ scale, others, pending }: ThinkingOptions) {
  const { t } = useTranslation(), namedLevels = pending ? levels : scale;
  return (value: string | null) => value === null
    ? (others.includes("auto") ? t("settings.values.default") : t(`${thinking}.name.auto`))
    : namedLevels.includes(value) || modes.has(value) ? t(`${thinking}.name.${value}`) : value;
}
function focusModelOption(event: KeyboardEvent<HTMLDivElement>) {
  const rail = event.currentTarget.getAttribute("role") === "menu";
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(rail ? "button" : '[role="option"]'));
  const at = buttons.findIndex(button => button === (rail ? event.target : document.activeElement));
  const target = navigatePicker(event, at, buttons.length, "wrap", rail ? getComputedStyle(event.currentTarget).direction === "rtl" : undefined);
  if (target !== undefined) buttons[target].focus();
}
function ThinkingSummary({ options }: { options: ThinkingOptions }) {
  const name = useThinkingName(options), animate = useMotionAllowed();
  const { selected, scale, editable, pending, failed } = options;
  return <span className="thinking-summary" data-pending={pending || undefined} data-failed={failed || undefined}>
    {editable && selected && scale.includes(selected) && <span className="thinking-ticks" aria-hidden>
      {scale.map(level => <m.i key={level} layoutId={animate ? level : undefined} transition={MOTION_SPRINGS.smooth} data-current={level === selected || undefined} />)}
    </span>}
    {(selected !== null || (!pending && !failed)) && <span className="max-w-28 truncate">{name(selected)}</span>}
    {pending && <LoadingRing className="size-3.5 shrink-0" />}
    {!pending && failed && <CircleAlert className="size-3.5 shrink-0 text-destructive" aria-hidden />}
    {editable && <ChevronRight className="size-3.5 shrink-0 rtl:rotate-180" aria-hidden />}
  </span>;
}
function ThinkingPicker({ options, onBack, onSelect }: { options: ThinkingOptions; onBack: () => void; onSelect: (value: string | null) => void }) {
  const { t } = useTranslation(), name = useThinkingName(options), animate = useMotionAllowed();
  const { scale, others, selected } = options;
  const checked = useRef<HTMLButtonElement>(null), returning = useRef<number>();
  const [preview, setPreview] = useState<string | null | undefined>();
  useEffect(() => () => window.clearTimeout(returning.current), []);
  const restoreChecked = () => { if (returning.current === undefined) checked.current?.focus(); };
  useLayoutEffect(restoreChecked, []);
  const choose = (value: string | null, pointer = false) => {
    if (returning.current !== undefined) return;
    if (value !== selected) onSelect(value);
    if (pointer) returning.current = window.setTimeout(onBack, 160); else onBack();
  };
  const current = preview === undefined ? selected : preview, index = scale.indexOf(current ?? "");
  const help = current === null || index >= 0 || current === "auto";
  function scrub(event: PointerEvent<HTMLDivElement>) {
    const { currentTarget: rail, pointerId, clientX, clientY } = event;
    if (event.type === "pointerdown") { if (!event.isPrimary || event.button !== 0) return; event.preventDefault(); rail.setPointerCapture(pointerId); }
    else if (!rail.hasPointerCapture(pointerId)) return;
    const { top, bottom, left, right, width } = rail.getBoundingClientRect();
    const x = getComputedStyle(rail).direction === "rtl" ? right - clientX : clientX - left;
    const button = rail.querySelectorAll("button")[Math.max(0, Math.min(scale.length - 1, Math.floor(x * scale.length / width)))];
    if (event.type !== "pointerup") button.focus({ preventScroll: true });
    else if (clientY >= top && clientY <= bottom && clientX >= left && clientX <= right) choose(button.value, true);
  }
  const item = (value: string | null, position?: number) => {
    const label = name(value), isLevel = position !== undefined && value !== null;
    const short = isLevel ? t(`${thinking}.short.${value}`) : undefined, isChecked = selected === value;
    return <button key={value ?? ""} type="button" role="menuitemradio" ref={isChecked ? checked : undefined}
      className={isLevel ? "thinking-level" : undefined} value={isLevel ? value : undefined}
      aria-label={short && !label.startsWith(short) ? `${short} (${label})` : label} aria-checked={isChecked}
      data-preview={current === value || undefined} tabIndex={current === value ? 0 : -1}
      onClick={event => { if (short === undefined || event.detail === 0) choose(value); }}
      onFocus={() => setPreview(value)} onBlur={() => setPreview(undefined)}
      onPointerMove={event => { if (event.pointerType === "mouse" && !event.buttons && returning.current === undefined) event.currentTarget.focus({ preventScroll: true }); }}
      onPointerLeave={event => { if (!event.buttons && event.currentTarget === document.activeElement) restoreChecked(); }}>
      {isLevel ? <span aria-hidden data-filled={position < index || undefined}><m.i layoutId={animate ? value : undefined} transition={MOTION_SPRINGS.smooth} /></span>
        : isChecked && <Check className="size-3.5 shrink-0" aria-hidden />}
      {short ?? label}
    </button>;
  };
  return <div className="thinking-picker">
    <div className="thinking-heading">
      <button type="button" aria-label={t("common.back")} onClick={onBack}><ArrowLeft className="size-4 rtl:rotate-180" aria-hidden /></button>
      {t(`${thinking}.title`)}
    </div>
    <div className="thinking-title"><BlurMorph contentKey={current ?? ""}>{name(current)}</BlurMorph></div>
    <div role="menu" aria-label={t(`${thinking}.title`)} onKeyDown={focusModelOption}>
      {scale.length > 0 && <div className="thinking-rail" style={{ "--fill": `${100 * (index + 0.5) / scale.length}%` } as CSSProperties}
        onPointerDown={scrub} onPointerMove={scrub} onPointerUp={scrub} onLostPointerCapture={restoreChecked}>
        <div className="thinking-track" data-empty={index < 0 || undefined} aria-hidden />
        {scale.map(item)}
      </div>}
      {scale.length > 0 && <div className="thinking-help"><BlurMorph contentKey={current ?? ""}>{help ? t(`${thinking}.help.${current ?? "auto"}`) : ""}</BlurMorph></div>}
      {others.length > 0 && <div className="thinking-extras">{others.map(mode => item(mode))}</div>}
    </div>
  </div>;
}
export function ModelPresetBadge(props: ModelPresetBadgeProps) {
  const {
    label, disabled, modelDetail, modelPreset, modelPresets = [], provider, providerLabel, modelOptionsControl,
    onPresetChange, onMenuOpenChange, onManageModels, onRequestComposerFocus, needsSetup = false, setupAttempt = 0,
    isHero, compactMeta = false, onClick,
  } = props;
  const { t } = useTranslation();
  const [open, setOpen] = useState(false), [tooltipOpen, setTooltipOpen] = useState(false), [thinkingOpen, setThinkingOpen] = useState(false);
  const thinkingId = useId(), escapeFocus = useOverlayEscapeFocus(), pickerRef = useRef<HTMLDivElement>(null);
  const listEnd = useFloatingListEnd(), focusAfterClose = useRef<"composer" | "management" | null>(null);
  useEffect(() => { onMenuOpenChange?.(open); }, [onMenuOpenChange, open]);
  const activeName = modelPreset?.trim() || "", listedIndex = modelPresets.findIndex(p => p.name === activeName), listed = modelPresets[listedIndex];
  const active: ModelPresetOption = { ...listed, name: activeName, model: modelDetail ?? listed?.model, provider: provider || listed?.provider };
  const currentIndex = Math.max(0, listedIndex);
  const presets = activeName && onPresetChange ? modelPresets.slice() : [active];
  if (activeName && onPresetChange) presets.splice(currentIndex, listed ? 1 : 0, active);
  const presetAt = (index: number) => presets[((index % presets.length) + presets.length) % presets.length];
  const options = modelOptionsControl?.data, effort = thinkingOptions(options ?? null);
  const showThinking = thinkingOpen && effort?.editable, speed = options?.capability.codex_fast_mode;
  const canSwitch = !onClick && presets.length > 1, canOpen = !onClick && (canSwitch || !!onManageModels || !!options);
  const openPicker = (thinkingMode: boolean) => { escapeFocus.rememberOpener(); setThinkingOpen(thinkingMode); setOpen(true); };
  useWorkspaceCommand("model", !disabled && canOpen ? () => openPicker(false) : undefined);
  useWorkspaceCommand("thinking", !disabled && canOpen && effort?.editable ? () => openPicker(true) : undefined);
  const switchLabel = t("thread.composer.switchModel", { defaultValue: "Switch model for this chat" });
  const details = [active.contextWindowTokens ? formatModelContextWindow(active.contextWindowTokens) : null, effort?.selected ?? active.reasoningEffort].filter(Boolean).join("  ");
  const tooltipParts = needsSetup ? [label] : [...new Set([label, modelDetail, providerLabel, details].filter(Boolean))];
  const selectPreset = (name: string, restoreFocus = true) => {
    if (restoreFocus) { if (open) focusAfterClose.current = "composer"; else requestAnimationFrame(() => onRequestComposerFocus?.()); }
    setOpen(false);
    if (name !== activeName) onPresetChange?.(name);
  };
  const chooseActive = () => {
    if (effort?.editable) return setThinkingOpen(true);
    if (effort?.pending) return;
    if (effort?.failed && effort.retry) return effort.retry();
    selectPreset(activeName);
  };
  const [motion, setMotion] = useState<{ index: number; width?: number; remainder: number; settling: boolean } | null>(null);
  const gestureRef = useRef<PresetGesture | null>(null), suppressClick = useRef<ReturnType<typeof setTimeout>>();
  const stride = pillHeight(compactMeta, isHero) + PILL_GAP_PX;
  const clearSuppressClick = () => { clearTimeout(suppressClick.current); suppressClick.current = undefined; };
  const clearGesture = () => {
    const gesture = gestureRef.current;
    if (!gesture) return;
    clearTimeout(gesture.timer);
    if (gesture.width !== undefined) gesture.target.removeEventListener("touchmove", preventTouchScroll);
    gestureRef.current = null;
  };
  useEffect(() => { if (!canSwitch) setMotion(null); return () => { clearGesture(); clearSuppressClick(); }; }, [canSwitch]);
  useEffect(() => { if (!motion?.settling) return; const timer = setTimeout(() => setMotion(null), SETTLE_MS + 80); return () => clearTimeout(timer); }, [motion?.settling]);
  const updateMotion = (gesture: PresetGesture) => {
    const raw = (gesture.startY - gesture.latestY) / stride;
    while (raw > gesture.step + HANDOFF_THRESHOLD) gesture.step++;
    while (raw < gesture.step - HANDOFF_THRESHOLD) gesture.step--;
    setMotion({ index: gesture.baseIndex + gesture.step, width: gesture.width, remainder: raw - gesture.step, settling: false });
  };
  const startGesture = ({ pointerId, clientY, currentTarget: target, pointerType, button }: PointerEvent<HTMLButtonElement>) => {
    clearSuppressClick();
    if (!canSwitch || gestureRef.current || motion || (pointerType === "mouse" && button !== 0)) return;
    const gesture: PresetGesture = { baseIndex: currentIndex, latestY: clientY, startY: clientY, pointerId, target, step: 0 };
    gesture.timer = setTimeout(() => {
      if (gestureRef.current !== gesture) return;
      gesture.width = Math.round(target.getBoundingClientRect().width);
      updateMotion(gesture);
      target.addEventListener("touchmove", preventTouchScroll, { passive: false });
      try { target.setPointerCapture(pointerId); } catch { /* The pointer may already have ended. */ }
    }, LONG_PRESS_MS);
    gestureRef.current = gesture;
  };
  const trackGesture = (event: PointerEvent<HTMLButtonElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (event.type === "pointerleave") { if (gesture.width === undefined) clearGesture(); return; }
    if (event.type === "pointermove") {
      gesture.latestY = event.clientY;
      if (gesture.width === undefined) { if (Math.abs(event.clientY - gesture.startY) > PRESS_SLOP_PX) clearGesture(); }
      else { event.preventDefault(); updateMotion(gesture); }
      return;
    }
    clearGesture();
    const { currentTarget: target, pointerId } = event;
    if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture?.(pointerId);
    if (event.type !== "pointerup" || gesture.width === undefined) return setMotion(null);
    // A synthesized click follows pointerup before the next task, but dragging off the pill can omit it.
    suppressClick.current = setTimeout(clearSuppressClick, 0);
    const selected = presetAt(gesture.baseIndex + gesture.step);
    setMotion(current => current && { ...current, remainder: 0, settling: true });
    if (selected && selected.name !== activeName) selectPreset(selected.name);
  };
  const pill = <PresetPill key={needsSetup ? setupAttempt : undefined} {...props} />;
  const trigger = {
    "aria-label": label,
    className: cn(
      "thread-composer-model-badge group inline-flex w-fit min-w-0 max-w-[min(18rem,44vw)] appearance-none border-0 bg-transparent p-0 shadow-none focus-visible:outline-none",
      compactMeta ? "touch-target h-7 max-w-[9rem]" : isHero ? "h-8" : "h-9",
      (onClick || canOpen) && "cursor-pointer", canOpen && "relative",
      canOpen && (motion ? "z-10 cursor-grabbing" : canSwitch && "cursor-grab"),
    ),
  };
  const Container = onClick ? "button" : "span";
  const badge = !canOpen ? <TooltipTrigger asChild>
    <Container {...trigger} data-setup-feedback={(needsSetup && setupAttempt > 0) || undefined}
      {...(onClick ? { type: "button" as const, disabled, onClick } : { tabIndex: 0 })}>{pill}</Container>
  </TooltipTrigger> : <Popover open={open} onOpenChange={next => { if (next) { focusAfterClose.current = null; setThinkingOpen(false); } setOpen(next); }}>
    <PopoverTrigger asChild>
      <TooltipTrigger asChild>
        <button {...trigger} {...escapeFocus.triggerProps} type="button" disabled={disabled}
          data-switching={motion ? "true" : undefined} aria-expanded={open}
          style={{ touchAction: "manipulation", width: motion?.width || undefined }}
          onPointerDown={startGesture} onPointerMove={trackGesture} onPointerLeave={trackGesture}
          onPointerUp={trackGesture} onPointerCancel={trackGesture} onLostPointerCapture={trackGesture}
          onContextMenu={event => { if (gestureRef.current?.width !== undefined) event.preventDefault(); }}
          onDragStart={event => event.preventDefault()}
          onKeyDown={event => {
            clearSuppressClick();
            if (!canSwitch || open) return;
            const target = navigatePicker(event, currentIndex, presets.length, "wrap");
            if (target !== undefined && presets[target].name !== activeName) selectPreset(presets[target].name, false);
          }}
          onClickCapture={event => {
            if (suppressClick.current === undefined) return;
            clearSuppressClick(); event.preventDefault(); event.stopPropagation();
          }}>
          {motion ? <>
            <span data-testid="composer-model-pill-layout" className="invisible inline-flex h-full shrink-0" aria-hidden>{pill}</span>
            <span data-testid="composer-model-pill-viewport" aria-hidden className={cn(
              "composer-model-pill-viewport pointer-events-none absolute -left-2 right-0 overflow-hidden bg-transparent",
              isHero ? "-bottom-2.5 -top-2.5" : "-bottom-3 -top-3",
            )}>
              <span data-testid="composer-model-pill-track" data-settling={motion.settling || undefined}
                className="composer-model-pill-track ml-auto flex w-[calc(100%-0.5rem)] flex-col items-end gap-1 will-change-transform"
                onTransitionEnd={event => { if (motion.settling && event.currentTarget === event.target) setMotion(null); }}
                style={{ paddingTop: isHero ? "10px" : "12px", transform: `translate3d(0, ${-stride * (2 + motion.remainder)}px, 0)` }}>
                {PILL_OFFSETS.map(offset => {
                  const index = motion.index + offset, { name, model, provider: itemProvider } = presetAt(index);
                  return <PresetPill key={index} label={name} modelDetail={model} provider={itemProvider} isHero={isHero}
                    compactMeta={compactMeta} offset={offset} scale={motion.settling ? 1 : dockScale(offset - motion.remainder)} />;
                })}
              </span>
            </span>
          </> : pill}
        </button>
      </TooltipTrigger>
    </PopoverTrigger>
    <PopoverContent ref={pickerRef} align="end" side="top" sideOffset={10} collisionPadding={effort || speed ? 8 : 12}
      role="dialog" aria-label={switchLabel} onOpenAutoFocus={event => event.preventDefault()}
      onEscapeKeyDown={event => { if (!showThinking) return escapeFocus.contentProps.onEscapeKeyDown(); event.preventDefault(); setThinkingOpen(false); }}
      onCloseAutoFocus={event => {
        // The previous Radix focus scope can restore focus after a new picker mounts.
        if (pickerRef.current) return event.preventDefault();
        if (focusAfterClose.current === "management") event.preventDefault();
        else if (focusAfterClose.current === "composer" && onRequestComposerFocus) { event.preventDefault(); onRequestComposerFocus(); }
        escapeFocus.contentProps.onCloseAutoFocus(event);
        focusAfterClose.current = null;
      }}
      className={cn(effort || speed ? "w-[min(19.125rem,calc(100vw-1rem))]" : "w-[min(18rem,calc(100vw-2rem))]",
        "flex max-h-[var(--radix-popover-content-available-height)] flex-col overflow-y-auto")}>
      <LayoutGroup id={thinkingId}>
        {showThinking && options && modelOptionsControl ? <ThinkingPicker options={effort} onBack={() => setThinkingOpen(false)}
            onSelect={reasoning_effort => modelOptionsControl.onChange({ ...options.value, reasoning_effort })} /> : <div role="listbox" aria-label={switchLabel} onKeyDown={focusModelOption}
          className={cn(fadingPanelListClassName, "min-h-11 max-h-[17.5rem] scroll-pb-4 space-y-0 pt-1")}>
          {presets.map(preset => {
            const selected = preset.name === activeName;
            return <PresetOption key={preset.name} preset={preset} label={preset.name || label} selected={selected}
              effort={selected ? effort : null} onSelect={selected ? chooseActive : () => selectPreset(preset.name)} />;
          })}
          <div ref={listEnd} aria-hidden="true" className="h-1" />
        </div>}
      </LayoutGroup>
      {!showThinking && effort?.failed && effort.retry && <div className="mt-1 flex shrink-0 items-center justify-between gap-2 border-t border-border/55 px-2.5 pt-1.5 text-xs text-destructive">
        <span role="alert" className="min-w-0 truncate">{t("settings.models.catalogUnavailable")}</span>
        <button type="button" onClick={effort.retry} className={cn(menuItem, "shrink-0 rounded-md px-2 py-1 text-xs font-medium text-foreground hover:bg-muted/70")}>{t("common.retry")}</button>
      </div>}
      {!showThinking && (onManageModels || speed) && <div className="model-options-row mt-1 flex shrink-0 items-center border-t border-border/55 pt-1">
        {onManageModels && <button type="button" onClick={() => { focusAfterClose.current = "management"; setOpen(false); onManageModels(); }}
          className={cn(menuItem, "flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm font-medium text-muted-foreground hover:text-foreground max-sm:min-h-11")}>
          <ModelsIcon className="size-4 shrink-0" /><span>{t("thread.composer.manageModels")}</span>
        </button>}
        {modelOptionsControl && options && speed && <CodexSpeedControl value={options.value.codex_fast_mode ?? speed.default}
          onChange={codex_fast_mode => modelOptionsControl.onChange({ ...options.value, codex_fast_mode })} ultrafastSupported={speed.ultrafast_supported} />}
      </div>}
    </PopoverContent>
  </Popover>;
  return <TooltipProvider>
    <Tooltip open={tooltipParts.length > 1 && tooltipOpen && !open && !motion} onOpenChange={setTooltipOpen}>
      {badge}
      <TooltipContent side="top" className="max-w-[min(24rem,calc(100vw-2rem))] space-y-1 break-words">
        {tooltipParts.map((part, index) => <p key={part} className={index === 0 ? "font-medium" : "whitespace-pre-wrap text-xs text-muted-foreground"}>
          {part}{index < tooltipParts.length - 1 ? " " : ""}
        </p>)}
      </TooltipContent>
    </Tooltip>
  </TooltipProvider>;
}
function PresetOption({ preset, label, selected, effort, onSelect }: {
  preset: ModelPresetOption; effort: ReturnType<typeof thinkingOptions>; label: string; selected: boolean; onSelect: () => void;
}) {
  const { t } = useTranslation();
  const warning = preset.providerMissing ? t("settings.models.providerSetupRequired") : undefined;
  const model = preset.model?.trim(), detail = model?.split("/").at(-1) || model, subtitle = warning ?? (detail !== label ? detail : null);
  const summaryId = useId(), row = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = row.current;
    if (!selected || !button) return;
    button.focus();
    return onNextFrame(() => { if (document.activeElement === button) button.scrollIntoView?.({ block: "center" }); });
  }, [selected]);
  return <button ref={row} type="button" role="option" aria-label={label} aria-selected={selected} aria-description={warning}
    aria-busy={effort?.pending || undefined} aria-haspopup={effort?.editable ? "menu" : undefined} aria-describedby={effort ? summaryId : undefined}
    onClick={onSelect} onKeyDown={event => {
      if (!effort?.editable) return;
      if (event.key !== (getComputedStyle(event.currentTarget).direction === "rtl" ? "ArrowLeft" : "ArrowRight")) return;
      event.preventDefault(); onSelect();
    }}
    className={cn(menuItem, "group flex min-h-9 w-full cursor-pointer gap-2.5 px-2.5 py-1.5 text-left hover:bg-muted/55 max-sm:min-h-11", selected && "bg-muted/55 text-foreground")}>
    {warning ? <CircleAlert aria-hidden className="size-4 shrink-0 text-amber-700 dark:text-amber-300" />
      : <PresetProviderIcon label={label} modelDetail={detail} provider={preset.provider} isHero={false} />}
    <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden whitespace-nowrap max-sm:flex-col max-sm:items-start max-sm:gap-0.5 max-sm:whitespace-normal">
      <span className="shrink-0 text-[13px] font-medium text-foreground max-sm:max-w-full max-sm:break-words">{label}</span>
      {subtitle && <span className={cn("max-w-full truncate text-[12px]", warning ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground")}>{subtitle}</span>}
    </span>
    {effort ? <span id={summaryId} className="min-w-0"><ThinkingSummary options={effort} /></span>
      : selected && <Check className="h-4 w-4 shrink-0 text-foreground/80" aria-hidden />}
  </button>;
}
function PresetPill({ label, modelDetail, provider, needsSetup = false, compactMeta = false, iconOnly, isHero, offset, scale }:
  ModelPresetBadgeProps & { offset?: number; scale?: number }) {
  const showLabel = !iconOnly || needsSetup;
  const providerName = needsSetup ? null : provider || inferProviderFromModelName(modelDetail || label);
  const labelRef = useRef<HTMLSpanElement>(null), motionAllowed = useMotionAllowed(), prevLabelRef = useRef(label);
  useEffect(() => {
    const prev = prevLabelRef.current; prevLabelRef.current = label;
    const node = labelRef.current;
    if (prev === label || !motionAllowed || offset !== undefined || needsSetup || typeof node?.animate !== "function") return;
    const animation = node.animate([{ opacity: 0, filter: "blur(2px)" }, { opacity: 1, filter: "blur(0px)" }],
      { duration: 160, easing: `cubic-bezier(${MOTION_EASE.join(", ")})` });
    return () => animation.cancel();
  }, [label, motionAllowed, needsSetup, offset]);
  useLayoutEffect(() => {
    const node = labelRef.current;
    if (!node) return;
    const update = () => node.toggleAttribute("data-overflow", node.scrollWidth > node.clientWidth + 1);
    if (typeof ResizeObserver === "undefined") { update(); return; }
    const observer = new ResizeObserver(update); observer.observe(node);
    return () => observer.disconnect();
  }, [label, showLabel]);
  const separator = needsSetup ? label.indexOf(" ") : -1;
  return <span data-needs-setup={needsSetup || undefined} data-preset-offset={offset} className={cn(
    "composer-model-badge composer-model-pill inline-flex h-full max-w-full min-w-0 shrink-0 items-center rounded-full font-medium text-foreground/70 w-fit",
    "transition-[color,background-color,border-color,transform] duration-150 ease-out group-focus-visible:ring-2 group-focus-visible:ring-ring/45",
    compactMeta ? cn("border border-transparent bg-transparent bg-clip-padding text-[12px] hover:bg-foreground/[0.04]",
      !showLabel ? "justify-center px-1.5" : needsSetup ? "px-2.5" : "gap-1.5 ps-[5px] pe-[9px]")
      : cn("glass-control border bg-clip-padding gap-1.5", isHero ? "text-[12px]" : "text-[12.5px]",
        isHero ? (needsSetup ? "px-3.5" : "ps-[7px] pe-[11px]") : (needsSetup ? "px-4" : "ps-[9px] pe-[13px]")),
    needsSetup && "composer-model-pill-setup", offset !== undefined && "composer-model-pill-dock",
  )} style={scale === undefined ? undefined : { height: pillHeight(compactMeta, isHero), transform: `scale(${scale.toFixed(4)})`, zIndex: Math.round(scale * 100) }}>
    {!needsSetup && <PresetProviderIcon label={label} modelDetail={modelDetail} provider={providerName} isHero={isHero || compactMeta}
      testId={`composer-model-logo${providerName ? `-${providerName}` : ""}`} />}
    {showLabel && <span ref={labelRef} data-optical-center={!needsSetup || undefined} className="thread-composer-model-label min-w-0 overflow-hidden whitespace-nowrap text-center leading-[1.25]">
      {!needsSetup ? label : separator < 0 ? <span className="text-foreground/80">{label}</span> : <span data-testid="composer-model-setup-label">
        <span className="text-muted-foreground/90 transition-colors duration-150 group-hover:text-muted-foreground motion-reduce:transition-none">{label.slice(0, separator)}</span>
        {" "}
        <span className="text-foreground/80 transition-colors duration-150 group-hover:text-foreground/90 motion-reduce:transition-none">{label.slice(separator + 1)}</span>
      </span>}
    </span>}
  </span>;
}
export function PresetProviderIcon({ label, modelDetail, provider, testId, isHero }: PillIdentity & { testId?: string }) {
  const brand = providerBrand(provider || inferProviderFromModelName(modelDetail || label));
  const { logoUrl, logoLoaded, onLogoError, onLogoLoad } = useLogoFallback(brand?.logoUrls);
  const surface = providerLogoSurface(brand, logoUrl), glyph = surface === "monochrome" || surface === "mark";
  const background = surface === "plate" ? "bg-white/95 ring-1 ring-inset ring-foreground/[0.10] dark:bg-white/90 dark:ring-white/20"
    : surface === "tile" ? "bg-transparent ring-1 ring-inset ring-foreground/[0.12] dark:ring-white/[0.16]" : "bg-transparent";
  return <span data-testid={testId} data-logo-surface={logoUrl ? surface : undefined} aria-hidden className={cn(
    "grid h-4 w-4 shrink-0 place-items-center overflow-hidden", (!logoUrl || !logoLoaded || !glyph) && "rounded-full",
    logoUrl && (logoLoaded ? background : "bg-muted"),
  )}>
    <span style={brand ? { backgroundColor: brand.color } : undefined} className={cn(
      "col-start-1 row-start-1 grid h-full w-full place-items-center rounded-full text-[7.5px] text-white transition-opacity duration-150",
      logoLoaded ? "opacity-0" : "opacity-100",
    )}>{brand ? brand.initials.slice(0, 2) : <ModelsIcon className="h-3 w-3 text-muted-foreground/65" />}</span>
    {logoUrl && <img src={logoUrl} alt="" draggable={false} decoding="async" loading="lazy" referrerPolicy="no-referrer"
      onLoad={onLogoLoad} onError={onLogoError} className={cn(
        "col-start-1 row-start-1 transition-[opacity,filter] duration-150",
        surface === "tile" ? "h-full w-full object-cover" : glyph ? cn("object-contain", isHero ? "h-3.5 w-3.5" : "h-[15px] w-[15px]") : "h-3 w-3 rounded-full object-contain",
        !logoLoaded ? "opacity-0" : surface !== "monochrome" ? "opacity-100"
          : "opacity-[0.72] group-hover:opacity-90 group-aria-expanded:opacity-90 group-aria-selected:opacity-90 dark:invert dark:opacity-[0.82] dark:group-hover:opacity-95 dark:group-aria-expanded:opacity-95 dark:group-aria-selected:opacity-95",
      )} />}
  </span>;
}
