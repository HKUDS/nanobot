import { m } from "motion/react";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";

import { CodexSpeedControl } from "@/components/ui/codex-speed-control";
import { LoadingRing } from "@/components/ui/loading-ring";
import { BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { ArrowLeft, Check, ChevronRight, CircleAlert } from "@/icons";
import type { ModelOptionsCapability, SessionModelOptions } from "@/lib/types";

import { navigatePicker } from "./picker-navigation";
import "./model-options-control.css";

export interface ModelOptionsControlProps {
  data: {
    value: SessionModelOptions;
    capability: ModelOptionsCapability;
    efforts: string[];
    effortsPending: boolean;
    effortsFailed?: boolean;
    onRetryEfforts?: () => void;
  } | null;
  onChange: (value: SessionModelOptions) => void;
  getPresetData?: (presetName: string) => ModelOptionsControlProps["data"];
  onInspectPresetChange?: (presetName: string | null) => void;
}

const thinking = "thread.composer.modelOptions.thinking";
const levels = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const modes = new Set(["auto", "ultra", "persistent"]);

export function thinkingOptions(data: ModelOptionsControlProps["data"]) {
  if (!data) return null;
  const preset = data.capability.reasoning_effort.default;
  const selected = data.value.reasoning_effort ?? preset;
  const values = new Set(data.efforts);
  if (preset) values.add(preset);
  if (selected) values.add(selected);
  const pending = data.effortsPending && (!values.size || [...values].some((value) => !data.efforts.includes(value)));
  const failed = Boolean(data.effortsFailed) && !pending && !data.efforts.length;
  if (!values.size && !pending && !failed) return null;

  const scale = levels.filter((level) => data.efforts.includes(level));
  const others: (string | null)[] = [...values].filter((value) => !scale.includes(value));
  if (preset === null && values.size > 0) others.push(null);
  return { selected, scale, others, pending, failed, retry: data.onRetryEfforts, editable: !pending && scale.length + others.length > 1 };
}

type ThinkingOptions = NonNullable<ReturnType<typeof thinkingOptions>>;

function useThinkingName({ scale, others, pending }: ThinkingOptions) {
  const { t } = useTranslation();
  const namedLevels = pending ? levels : scale;
  return (value: string | null) => {
    if (value === null) return others.includes("auto") ? t("settings.values.default") : t(`${thinking}.name.auto`);
    return namedLevels.includes(value) || modes.has(value) ? t(`${thinking}.name.${value}`) : value;
  };
}

export function ThinkingEffortLabel({ options }: { options: ThinkingOptions }) {
  const name = useThinkingName(options);
  return <>{name(options.selected)}</>;
}

export function ThinkingSummary({ options }: { options: ThinkingOptions }) {
  const name = useThinkingName(options);
  const animate = useMotionAllowed();
  const { selected, scale, editable, pending, failed } = options;
  return (
    <span className="thinking-summary" data-pending={pending || undefined} data-failed={failed || undefined}>
      {editable && selected && scale.includes(selected) && (
        <span className="thinking-ticks" aria-hidden>
          {scale.map((level) => <m.i key={level} layoutId={animate ? level : undefined}
            transition={MOTION_SPRINGS.smooth} data-current={level === selected || undefined} />)}
        </span>
      )}
      {(selected !== null || (!pending && !failed)) && <span className="max-w-28 truncate">{name(selected)}</span>}
      {pending && <LoadingRing className="size-3.5 shrink-0" />}
      {!pending && failed && <CircleAlert className="size-3.5 shrink-0 text-destructive" aria-hidden />}
      {editable && <ChevronRight className="size-3.5 shrink-0 rtl:rotate-180" aria-hidden />}
    </span>
  );
}

export function navigateModelOptions(event: React.KeyboardEvent, index: number, count: number, rtl?: boolean) {
  return navigatePicker(event, index, count, "wrap", rtl);
}

export function focusModelOption(event: React.KeyboardEvent<HTMLDivElement>) {
  const rail = event.currentTarget.getAttribute("role") === "menu";
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(rail ? "button" : '[role="option"]'));
  const at = buttons.findIndex(button => button === (rail ? event.target : document.activeElement));
  const rtl = rail ? getComputedStyle(event.currentTarget).direction === "rtl" : undefined;
  const target = navigateModelOptions(event, at, buttons.length, rtl);
  if (target !== undefined) buttons[target].focus();
}

export function ThinkingPicker({ options, presetLabel, commitAlways = false, onBack, onSelect }: {
  options: ThinkingOptions;
  presetLabel?: string;
  commitAlways?: boolean;
  onBack: () => void;
  onSelect: (value: string | null) => void;
}) {
  const { t } = useTranslation();
  const name = useThinkingName(options);
  const animate = useMotionAllowed();
  const { scale, others, selected } = options;
  const checked = useRef<HTMLButtonElement>(null);
  const returning = useRef<number>();
  useEffect(() => () => window.clearTimeout(returning.current), []);

  function choose(value: string | null, pointer = false) {
    if (returning.current !== undefined) return;
    if (commitAlways || value !== selected) onSelect(value);
    if (pointer) returning.current = window.setTimeout(onBack, 160);
    else onBack();
  }

  const [preview, setPreview] = useState<string | null | undefined>();
  const current = preview === undefined ? selected : preview;
  const index = scale.indexOf(current ?? "");
  const help = current === null || index >= 0 || current === "auto";

  function restoreChecked() {
    if (returning.current === undefined) checked.current?.focus();
  }
  useLayoutEffect(restoreChecked, []);

  function scrub(event: PointerEvent<HTMLDivElement>) {
    const { currentTarget: rail, pointerId, clientX, clientY } = event;
    if (event.type === "pointerdown") {
      if (!event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      rail.setPointerCapture(pointerId);
    } else if (!rail.hasPointerCapture(pointerId)) return;
    const { top, bottom, left, right, width } = rail.getBoundingClientRect();
    const x = getComputedStyle(rail).direction === "rtl" ? right - clientX : clientX - left;
    const at = Math.max(0, Math.min(scale.length - 1, Math.floor(x * scale.length / width)));
    const button = rail.querySelectorAll("button")[at];
    if (event.type !== "pointerup") button.focus({ preventScroll: true });
    else if (clientY >= top && clientY <= bottom && clientX >= left && clientX <= right) choose(button.value, true);
  }

  function item(value: string | null, position?: number) {
    const label = name(value);
    const isLevel = position !== undefined && value !== null;
    const short = isLevel ? t(`${thinking}.short.${value}`) : undefined;
    const isChecked = selected === value;
    return (
      <button key={value ?? ""} type="button" role="menuitemradio" ref={isChecked ? checked : undefined}
        className={isLevel ? "thinking-level" : undefined} value={isLevel ? value : undefined}
        aria-label={short && !label.startsWith(short) ? `${short} (${label})` : label} aria-checked={isChecked}
        data-preview={current === value || undefined} tabIndex={current === value ? 0 : -1}
        onClick={event => { if (short === undefined || event.detail === 0) choose(value); }}
        onFocus={() => setPreview(value)} onBlur={() => setPreview(undefined)}
        onPointerMove={event => {
          if (event.pointerType === "mouse" && !event.buttons && returning.current === undefined) {
            event.currentTarget.focus({ preventScroll: true });
          }
        }}
        onPointerLeave={event => {
          if (!event.buttons && event.currentTarget === document.activeElement) restoreChecked();
        }}>
        {isLevel ? (
          <span aria-hidden data-filled={position < index || undefined}>
            <m.i layoutId={animate ? value : undefined} transition={MOTION_SPRINGS.smooth} />
          </span>
        ) : isChecked && <Check className="size-3.5 shrink-0" aria-hidden />}
        {short ?? label}
      </button>
    );
  }

  return (
    <div className="thinking-picker">
      <div className="thinking-heading">
        <button type="button" aria-label={t("common.back")} onClick={onBack}>
          <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />
        </button>
        {t(`${thinking}.title`)}
      </div>
      {presetLabel ? (
        <div className="truncate px-3 text-[12px] text-muted-foreground">{presetLabel}</div>
      ) : null}
      <div className="thinking-title"><BlurMorph contentKey={current ?? ""}>{name(current)}</BlurMorph></div>
      <div role="menu" aria-label={t(`${thinking}.title`)} onKeyDown={focusModelOption}>
        {scale.length > 0 && (
          <div className="thinking-rail" style={{ "--fill": `${100 * (index + 0.5) / scale.length}%` } as CSSProperties}
            onPointerDown={scrub} onPointerMove={scrub} onPointerUp={scrub} onLostPointerCapture={restoreChecked}>
            <div className="thinking-track" data-empty={index < 0 || undefined} aria-hidden />
            {scale.map(item)}
          </div>
        )}
        {scale.length > 0 && <div className="thinking-help">
          <BlurMorph contentKey={current ?? ""}>{help ? t(`${thinking}.help.${current ?? "auto"}`) : ""}</BlurMorph>
        </div>}
        {others.length > 0 && <div className="thinking-extras">{others.map(mode => item(mode))}</div>}
      </div>
    </div>
  );
}

export function ModelSpeedControl({ data, onChange }: ModelOptionsControlProps) {
  const speed = data?.capability.codex_fast_mode;
  if (!data || !speed) return null;
  return <CodexSpeedControl value={data.value.codex_fast_mode ?? speed.default}
    onChange={(codex_fast_mode) => onChange({ ...data.value, codex_fast_mode })}
    ultrafastSupported={speed.ultrafast_supported} />;
}
