import { LayoutGroup } from "motion/react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useWorkspaceCommand } from "@/hooks/useWorkspaceCommand";
import { Check, ChevronRight, CircleAlert, ModelsIcon } from "@/icons";
import { fadingPanelListClassName, floatingItemClassName, floatingItemFocusClassName, useFloatingListEnd } from "@/components/ui/floating-surface";
import { MOTION_EASE } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { useOverlayEscapeFocus } from "@/hooks/useOverlayEscapeFocus";
import { formatModelContextWindow } from "@/lib/model-context-format";
import { inferProviderFromModelName, providerBrand, providerLogoSurface } from "@/lib/provider-brand";
import type { SessionModelOptions } from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  ModelSpeedControl, ThinkingEffortLabel, ThinkingPicker, ThinkingSummary, thinkingOptions, focusModelOption, navigateModelOptions,
  type ModelOptionsControlProps,
} from "./ModelOptionsControl";
import { onNextFrame } from "./useComposerSizing";

const menuItem = cn(floatingItemClassName, floatingItemFocusClassName);

export interface ModelPresetOption {
  name: string;
  contextWindowTokens?: number;
  reasoningEffort?: string | null;
  model?: string | null;
  provider?: string | null;
  providerMissing?: boolean;
}

interface PillIdentity {
  label: string;
  modelDetail?: string | null;
  provider?: string | null;
  isHero: boolean;
}

interface ModelPresetBadgeProps extends PillIdentity {
  disabled?: boolean;
  modelPreset?: string | null;
  modelPresets?: ModelPresetOption[];
  onPresetChange?: (name: string, options?: SessionModelOptions) => void;
  modelOptionsControl?: ModelOptionsControlProps;
  onMenuOpenChange?: (open: boolean) => void;
  onManageModels?: () => void;
  onRequestComposerFocus?: () => void;
  providerLabel?: string | null;
  needsSetup?: boolean;
  setupAttempt?: number;
  compactMeta?: boolean;
  iconOnly?: boolean;
  onClick?: () => void;
}

export function ModelPresetBadge(props: ModelPresetBadgeProps) {
  const {
    label, disabled, modelDetail, modelPreset, modelPresets = [], provider, providerLabel,
    modelOptionsControl, onPresetChange, onMenuOpenChange, onManageModels, onRequestComposerFocus,
    needsSetup = false, setupAttempt = 0, isHero, compactMeta = false, onClick,
  } = props;
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const [thinkingPresetName, setThinkingPresetName] = useState<string | null>(null);
  const thinkingId = useId();
  const escapeFocus = useOverlayEscapeFocus();
  const pickerRef = useRef<HTMLDivElement>(null);
  const listEnd = useFloatingListEnd();
  const focusAfterClose = useRef<"composer" | "management" | null>(null);
  useEffect(() => { onMenuOpenChange?.(open); }, [onMenuOpenChange, open]);

  const activeName = modelPreset?.trim() || "";
  const listedIndex = modelPresets.findIndex(preset => preset.name === activeName);
  const listed = modelPresets[listedIndex];
  const active: ModelPresetOption = {
    ...listed, name: activeName, model: modelDetail ?? listed?.model, provider: provider || listed?.provider,
  };
  const currentIndex = Math.max(0, listedIndex);
  const presets = activeName && onPresetChange ? modelPresets.slice() : [active];
  if (activeName && onPresetChange) presets.splice(currentIndex, listed ? 1 : 0, active);
  const options = modelOptionsControl?.data;
  const effort = thinkingOptions(options ?? null);
  const onInspectPresetChange = modelOptionsControl?.onInspectPresetChange;
  useEffect(() => {
    onInspectPresetChange?.(thinkingPresetName && thinkingPresetName !== activeName ? thinkingPresetName : null);
  }, [activeName, onInspectPresetChange, thinkingPresetName]);
  const thinkingTargetData = thinkingPresetName === null
    ? null
    : thinkingPresetName === activeName
      ? options ?? null
      : modelOptionsControl?.getPresetData?.(thinkingPresetName) ?? null;
  const thinkingTargetEffort = thinkingOptions(thinkingTargetData);
  const showThinking = Boolean(thinkingPresetName !== null && thinkingTargetEffort?.editable);
  const speed = options?.capability.codex_fast_mode;
  const canSwitch = !onClick && presets.length > 1;
  const canOpen = !onClick && (canSwitch || !!onManageModels || !!options);
  function openPicker(thinking: boolean) {
    escapeFocus.rememberOpener();
    setThinkingPresetName(thinking ? activeName : null);
    setOpen(true);
  }
  useWorkspaceCommand("model", !disabled && canOpen ? () => openPicker(false) : undefined);
  useWorkspaceCommand("thinking", !disabled && canOpen && effort?.editable ? () => openPicker(true) : undefined);
  const switchLabel = t("thread.composer.switchModel", { defaultValue: "Switch model for this chat" });
  const details = [
    active.contextWindowTokens ? formatModelContextWindow(active.contextWindowTokens) : null,
    effort?.selected ?? active.reasoningEffort,
  ].filter(Boolean).join("  ");
  const tooltipParts = needsSetup ? [label] : [...new Set([label, modelDetail, providerLabel, details].filter(Boolean))];

  function selectPreset(name: string, restoreFocus = true) {
    if (restoreFocus) {
      if (open) focusAfterClose.current = "composer";
      else requestAnimationFrame(() => onRequestComposerFocus?.());
    }
    setOpen(false);
    if (name !== activeName) onPresetChange?.(name);
  }

  function chooseActive() {
    if (effort?.editable) return setThinkingPresetName(activeName);
    if (effort?.pending) return;
    if (effort?.failed && effort.retry) return effort.retry();
    selectPreset(activeName);
  }

  const pill = <PresetPill key={needsSetup ? setupAttempt : undefined} {...props} />;
  const trigger = {
    "aria-label": label,
    className: cn(
      "thread-composer-model-badge group inline-flex w-fit min-w-0 max-w-[min(18rem,44vw)] appearance-none border-0 bg-transparent p-0 shadow-none focus-visible:outline-none",
      compactMeta ? "touch-target h-7 max-w-[9rem]" : isHero ? "h-8" : "h-9",
      (onClick || canOpen) && "cursor-pointer",
      canOpen && "relative",
    ),
  };
  const Container = onClick ? "button" : "span";
  const badge = !canOpen ? (
    <TooltipTrigger asChild>
      <Container {...trigger} data-setup-feedback={needsSetup && setupAttempt > 0 || undefined}
        {...onClick ? { type: "button" as const, disabled, onClick } : { tabIndex: 0 }}>
        {pill}
      </Container>
    </TooltipTrigger>
  ) : (
    <Popover open={open} onOpenChange={next => {
      if (next) focusAfterClose.current = null;
      setThinkingPresetName(null);
      setOpen(next);
    }}>
      <PopoverTrigger asChild>
        <TooltipTrigger asChild>
          <button {...trigger} {...escapeFocus.triggerProps} type="button" disabled={disabled}
            aria-expanded={open}
            style={{ touchAction: "manipulation" }}
            onKeyDown={event => {
              if (!canSwitch || open) return;
              const target = navigateModelOptions(event, currentIndex, presets.length);
              if (target !== undefined && presets[target].name !== activeName) selectPreset(presets[target].name, false);
            }}>
            {pill}
          </button>
        </TooltipTrigger>
      </PopoverTrigger>
      <PopoverContent ref={pickerRef} align="end" side="top" sideOffset={10} collisionPadding={effort || speed ? 8 : 12}
        role="dialog" aria-label={switchLabel} onOpenAutoFocus={event => event.preventDefault()}
        onEscapeKeyDown={event => {
          if (!showThinking) return escapeFocus.contentProps.onEscapeKeyDown();
          event.preventDefault();
          setThinkingPresetName(null);
        }}
        onCloseAutoFocus={event => {
          // The previous Radix focus scope can restore focus after a new picker mounts.
          if (pickerRef.current) return event.preventDefault();
          if (focusAfterClose.current === "management") event.preventDefault();
          else if (focusAfterClose.current === "composer" && onRequestComposerFocus) {
            event.preventDefault();
            onRequestComposerFocus();
          }
          escapeFocus.contentProps.onCloseAutoFocus(event);
          focusAfterClose.current = null;
        }}
        className={cn(
          effort || speed ? "w-[min(19.125rem,calc(100vw-1rem))]" : "w-[min(18rem,calc(100vw-2rem))]",
          "flex max-h-[var(--radix-popover-content-available-height)] flex-col overflow-y-auto",
        )}>
        <LayoutGroup id={thinkingId}>
          {showThinking && thinkingTargetEffort && modelOptionsControl ? (
            <ThinkingPicker
              options={thinkingTargetEffort}
              presetLabel={thinkingPresetName && thinkingPresetName !== activeName ? thinkingPresetName : undefined}
              commitAlways={Boolean(thinkingPresetName && thinkingPresetName !== activeName)}
              onBack={() => setThinkingPresetName(null)}
              onSelect={reasoning_effort => {
                if (thinkingPresetName === null || thinkingPresetName === activeName) {
                  if (options) modelOptionsControl.onChange({ ...options.value, reasoning_effort });
                  return;
                }
                onPresetChange?.(thinkingPresetName, { reasoning_effort, codex_fast_mode: null });
              }}
            />
          ) : (
            <div role="listbox" aria-label={switchLabel} onKeyDown={focusModelOption}
              className={cn(fadingPanelListClassName, "min-h-11 max-h-[17.5rem] scroll-pb-4 space-y-0 pt-1")}>
              {presets.map(preset => {
                const selected = preset.name === activeName;
                const presetEffort = selected
                  ? effort
                  : (!preset.providerMissing ? thinkingOptions(modelOptionsControl?.getPresetData?.(preset.name) ?? null) : null);
                return (
                  <PresetOption
                    key={preset.name}
                    preset={preset}
                    label={preset.name || label}
                    selected={selected}
                    effort={presetEffort}
                    onSelect={selected ? chooseActive : () => selectPreset(preset.name)}
                    onConfigureThinking={presetEffort?.editable
                      ? () => setThinkingPresetName(preset.name)
                      : undefined}
                  />
                );
              })}
              <div ref={listEnd} aria-hidden="true" className="h-1" />
            </div>
          )}
        </LayoutGroup>
        {!showThinking && effort?.failed && effort.retry && (
          <div className="mt-1 flex shrink-0 items-center justify-between gap-2 border-t border-border/55 px-2.5 pt-1.5 text-xs text-destructive">
            <span role="alert" className="min-w-0 truncate">{t("settings.models.catalogUnavailable")}</span>
            <button type="button" onClick={effort.retry} className={cn(menuItem,
              "shrink-0 rounded-md px-2 py-1 text-xs font-medium text-foreground hover:bg-muted/70",
            )}>
              {t("common.retry")}
            </button>
          </div>
        )}
        {!showThinking && (onManageModels || speed) && (
          <div className="model-options-row mt-1 flex shrink-0 flex-wrap items-center justify-between gap-1 border-t border-border/55 pt-1">
            {onManageModels && (
              <button type="button" onClick={() => {
                focusAfterClose.current = "management";
                setOpen(false);
                onManageModels();
              }} className={cn(menuItem,
                "flex min-h-9 min-w-[8.5rem] flex-1 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm font-medium text-muted-foreground hover:text-foreground max-sm:min-h-11",
              )}>
                <ModelsIcon className="size-4 shrink-0" />
                <span className="truncate">{t("thread.composer.manageModels")}</span>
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
      <Tooltip open={tooltipParts.length > 1 && tooltipOpen && !open} onOpenChange={setTooltipOpen}>
        {badge}
        <TooltipContent side="top" className="max-w-[min(24rem,calc(100vw-2rem))] space-y-1 break-words">
          {tooltipParts.map((part, index) => (
            <p key={part} className={index === 0 ? "font-medium" : "whitespace-pre-wrap text-xs text-muted-foreground"}>
              {part}{index < tooltipParts.length - 1 ? " " : ""}
            </p>
          ))}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function PresetOption({ preset, label, selected, effort, onSelect, onConfigureThinking }: {
  preset: ModelPresetOption;
  effort: ReturnType<typeof thinkingOptions>;
  label: string;
  selected: boolean;
  onSelect: () => void;
  onConfigureThinking?: () => void;
}) {
  const { t } = useTranslation();
  const warning = preset.providerMissing ? t("settings.models.providerSetupRequired") : undefined;
  const model = preset.model?.trim();
  const detail = model?.split("/").at(-1) || model;
  const subtitle = warning ?? (detail !== label ? detail : null);
  const summaryId = useId();
  const row = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = row.current;
    if (!selected || !button) return;
    button.focus();
    return onNextFrame(() => {
      if (document.activeElement === button) button.scrollIntoView?.({ block: "center" });
    });
  }, [selected]);
  const showNonActiveThinking = !selected && Boolean(effort?.editable && onConfigureThinking);
  const optionButton = (
    <button ref={row} type="button" role="option" aria-label={label} aria-selected={selected} aria-description={warning}
      aria-busy={effort?.pending || undefined} aria-haspopup={effort?.editable ? "menu" : undefined}
      aria-describedby={selected ? (effort ? summaryId : undefined) : (showNonActiveThinking ? summaryId : undefined)} onClick={onSelect}
      onKeyDown={event => {
        if (!effort?.editable) return;
        const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
        if (event.key !== (rtl ? "ArrowLeft" : "ArrowRight")) return;
        event.preventDefault();
        (onConfigureThinking ?? onSelect)();
      }}
      className={cn(menuItem,
        "group flex min-h-9 min-w-0 flex-1 cursor-pointer gap-2.5 px-2.5 py-1.5 text-left max-sm:min-h-11",
        showNonActiveThinking ? "hover:bg-transparent" : "w-full hover:bg-muted/55",
        selected && "bg-muted/55 text-foreground",
      )}>
      {warning ? <CircleAlert aria-hidden className="size-4 shrink-0 text-amber-700 dark:text-amber-300" />
        : <PresetProviderIcon label={label} modelDetail={detail} provider={preset.provider} isHero={false} />}
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden whitespace-nowrap max-sm:flex-col max-sm:items-start max-sm:gap-0.5 max-sm:whitespace-normal">
        <span className="shrink-0 text-[13px] font-medium text-foreground max-sm:max-w-full max-sm:break-words">{label}</span>
        {subtitle && <span className={cn("max-w-full truncate text-[12px]", warning ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground")}>{subtitle}</span>}
      </span>
      {selected && effort ? <span id={summaryId} className="min-w-0"><ThinkingSummary options={effort} /></span>
        : selected && <Check className="h-4 w-4 shrink-0 text-foreground/80" aria-hidden />}
    </button>
  );
  if (!showNonActiveThinking || !effort || !onConfigureThinking) return optionButton;
  return (
    <div className="group/preset flex items-center rounded-lg transition-colors hover:bg-muted/55">
      {optionButton}
      <button
        type="button"
        tabIndex={-1}
        data-testid={`preset-thinking-trigger-${preset.name}`}
        aria-label={t("thread.composer.modelOptions.thinking.configureFor", {
          model: label,
          defaultValue: "Thinking mode for {{model}}",
        })}
        aria-haspopup="menu"
        onClick={event => {
          event.stopPropagation();
          onConfigureThinking();
        }}
        className={cn(
          menuItem,
          "me-1 inline-flex h-7 shrink-0 cursor-pointer items-center gap-0.5 rounded-md px-1.5 text-[12px] text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground max-sm:h-9 max-sm:px-2",
        )}
      >
        <span id={summaryId} className="max-w-20 truncate"><ThinkingEffortLabel options={effort} /></span>
        <ChevronRight className="size-3.5 shrink-0 rtl:rotate-180" aria-hidden />
      </button>
    </div>
  );
}

function PresetPill({ label, modelDetail, provider, needsSetup = false, compactMeta = false, iconOnly, isHero }:
  ModelPresetBadgeProps) {
  const showLabel = !iconOnly || needsSetup;
  const providerName = needsSetup ? null : provider || inferProviderFromModelName(modelDetail || label);
  const labelRef = useRef<HTMLSpanElement>(null);
  const motionAllowed = useMotionAllowed();
  const prevLabelRef = useRef(label);
  useEffect(() => {
    const prev = prevLabelRef.current;
    prevLabelRef.current = label;
    const node = labelRef.current;
    if (prev === label || !motionAllowed || needsSetup || typeof node?.animate !== "function") return;
    const animation = node.animate(
      [{ opacity: 0, filter: "blur(2px)" }, { opacity: 1, filter: "blur(0px)" }],
      { duration: 160, easing: `cubic-bezier(${MOTION_EASE.join(", ")})` },
    );
    return () => animation.cancel();
  }, [label, motionAllowed, needsSetup]);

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
    <span data-needs-setup={needsSetup || undefined}
      className={cn(
        "composer-model-badge composer-model-pill inline-flex h-full max-w-full min-w-0 shrink-0 items-center rounded-full font-medium text-foreground/70 w-fit",
        "transition-[color,background-color,border-color,transform] duration-150 ease-out group-focus-visible:ring-2 group-focus-visible:ring-ring/45",
        compactMeta ? cn(
          "border border-transparent bg-transparent bg-clip-padding text-[12px] hover:bg-foreground/[0.04]",
          !showLabel ? "justify-center px-1.5" : needsSetup ? "px-2.5" : "gap-1.5 ps-[5px] pe-[9px]",
        ) : cn(
          "glass-control border bg-clip-padding gap-1.5",
          isHero ? "text-[12px]" : "text-[12.5px]",
          isHero ? (needsSetup ? "px-3.5" : "ps-[7px] pe-[11px]") : (needsSetup ? "px-4" : "ps-[9px] pe-[13px]"),
        ),
        needsSetup && "composer-model-pill-setup",
      )}>
      {!needsSetup && (
        <PresetProviderIcon label={label} modelDetail={modelDetail} provider={providerName} isHero={isHero || compactMeta}
          testId={`composer-model-logo${providerName ? `-${providerName}` : ""}`} />
      )}
      {showLabel && (
        <span ref={labelRef} data-optical-center={!needsSetup || undefined}
          className="thread-composer-model-label min-w-0 overflow-hidden whitespace-nowrap text-center leading-[1.25]">
          {needsSetup ? <SetupPromptLabel label={label} /> : label}
        </span>
      )}
    </span>
  );
}

function SetupPromptLabel({ label }: { label: string }) {
  const separator = label.indexOf(" ");
  if (separator < 0) return <span className="text-foreground/80">{label}</span>;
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

export function PresetProviderIcon({ label, modelDetail, provider, testId, isHero }: PillIdentity & { testId?: string }) {
  const brand = providerBrand(provider || inferProviderFromModelName(modelDetail || label));
  const { logoUrl, logoLoaded, onLogoError, onLogoLoad } = useLogoFallback(brand?.logoUrls);
  const surface = providerLogoSurface(brand, logoUrl);
  const glyph = surface === "monochrome" || surface === "mark";
  const background = surface === "plate" ? "bg-white/95 ring-1 ring-inset ring-foreground/[0.10] dark:bg-white/90 dark:ring-white/20"
    : surface === "tile" ? "bg-transparent ring-1 ring-inset ring-foreground/[0.12] dark:ring-white/[0.16]" : "bg-transparent";
  return (
    <span data-testid={testId} data-logo-surface={logoUrl ? surface : undefined} aria-hidden className={cn(
      "grid h-4 w-4 shrink-0 place-items-center overflow-hidden",
      (!logoUrl || !logoLoaded || !glyph) && "rounded-full",
      logoUrl && (logoLoaded ? background : "bg-muted"),
    )}>
      <span style={brand ? { backgroundColor: brand.color } : undefined} className={cn(
        "col-start-1 row-start-1 grid h-full w-full place-items-center rounded-full text-[7.5px] text-white transition-opacity duration-150",
        logoLoaded ? "opacity-0" : "opacity-100",
      )}>
        {brand ? brand.initials.slice(0, 2) : <ModelsIcon className="h-3 w-3 text-muted-foreground/65" />}
      </span>
      {logoUrl && (
        <img src={logoUrl} alt="" draggable={false} decoding="async" loading="lazy" referrerPolicy="no-referrer"
          onLoad={onLogoLoad} onError={onLogoError} className={cn(
            "col-start-1 row-start-1 transition-[opacity,filter] duration-150",
            surface === "tile" ? "h-full w-full object-cover"
              : glyph ? cn("object-contain", isHero ? "h-3.5 w-3.5" : "h-[15px] w-[15px]") : "h-3 w-3 rounded-full object-contain",
            !logoLoaded ? "opacity-0" : surface !== "monochrome" ? "opacity-100"
              : "opacity-[0.72] group-hover:opacity-90 group-aria-expanded:opacity-90 group-aria-selected:opacity-90 dark:invert dark:opacity-[0.82] dark:group-hover:opacity-95 dark:group-aria-expanded:opacity-95 dark:group-aria-selected:opacity-95",
          )} />
      )}
    </span>
  );
}
