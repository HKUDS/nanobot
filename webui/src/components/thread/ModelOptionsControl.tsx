import { motion } from "motion/react";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";

import { CodexSpeedControl } from "@/components/ui/codex-speed-control";
import { LoadingRing } from "@/components/ui/loading-ring";
import { BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { ArrowLeft, Check, ChevronRight, CircleAlert } from "@/icons";
import type { ModelOptionsCapability, SessionModelOptions } from "@/lib/types";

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

  // Catalogs may list strongest first. Only rank levels the model actually offers.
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
    // Out-of-catalog presets can be remapped by the provider. Show the saved value verbatim.
    return namedLevels.includes(value) || modes.has(value) ? t(`${thinking}.name.${value}`) : value;
  };
}

export function ThinkingSummary({ options }: { options: ThinkingOptions }) {
  const name = useThinkingName(options);
  const animate = useMotionAllowed();
  const { selected, scale, editable, pending, failed } = options;
  return (
    <span className="thinking-summary" data-pending={pending || undefined} data-failed={failed || undefined}>
      {editable && selected && scale.includes(selected) && (
        <span className="thinking-ticks" aria-hidden>
          {scale.map((level) => <motion.i key={level} layoutId={animate ? level : undefined}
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

export function ThinkingPicker({ options, onBack, onSelect }: {
  options: ThinkingOptions;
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
    if (value !== selected) onSelect(value);
    // Keep the pressed rail under the finger until the browser dispatches the tap's click.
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

  function hit(event: PointerEvent<HTMLDivElement>) {
    const rail = event.currentTarget;
    const rect = rail.getBoundingClientRect();
    const x = getComputedStyle(rail).direction === "rtl" ? rect.right - event.clientX : event.clientX - rect.left;
    const at = Math.max(0, Math.min(scale.length - 1, Math.floor(x * scale.length / rect.width)));
    return rail.querySelectorAll("button")[at];
  }

  // Hover, dragging and keys share one focus target so Enter always confirms the preview.
  function item(value: string | null, short?: string) {
    const label = name(value);
    return {
      ref: selected === value ? checked : undefined,
      role: "menuitemradio",
      "aria-label": short && !label.startsWith(short) ? `${short} (${label})` : label,
      "aria-checked": selected === value,
      "data-preview": current === value || undefined,
      tabIndex: current === value ? 0 : -1,
      onFocus: () => setPreview(value),
      onBlur: () => setPreview(undefined),
      onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
        if (event.pointerType === "mouse" && !event.buttons && returning.current === undefined) {
          event.currentTarget.focus({ preventScroll: true });
        }
      },
      onPointerLeave: (event: PointerEvent<HTMLButtonElement>) => {
        if (!event.buttons && event.currentTarget === document.activeElement) restoreChecked();
      },
    };
  }

  return (
    <div className="thinking-picker">
      <div className="thinking-heading">
        <button type="button" aria-label={t("common.back")} onClick={onBack}>
          <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />
        </button>
        {t(`${thinking}.title`)}
      </div>
      <div className="thinking-title"><BlurMorph contentKey={current ?? ""}>{name(current)}</BlurMorph></div>
      <div role="menu" aria-label={t(`${thinking}.title`)}
        onKeyDown={(event) => {
          const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
          const at = buttons.indexOf(event.target as HTMLButtonElement);
          const step = getComputedStyle(event.currentTarget).direction === "rtl" ? -1 : 1;
          const targets: Record<string, number> = {
            ArrowLeft: at - step, ArrowRight: at + step, ArrowUp: at - 1, ArrowDown: at + 1,
            Home: 0, End: buttons.length - 1,
          };
          const target = targets[event.key];
          if (target === undefined) return;
          event.preventDefault();
          buttons[(target + buttons.length) % buttons.length].focus();
        }}>
        {scale.length > 0 && (
          <div className="thinking-rail" style={{ "--fill": `${100 * (index + 0.5) / scale.length}%` } as CSSProperties}
            onMouseDown={(event) => event.preventDefault()}
            onPointerDown={(event) => {
              if (!event.isPrimary || event.button !== 0) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              hit(event).focus({ preventScroll: true });
            }}
            onPointerMove={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) hit(event).focus({ preventScroll: true });
            }}
            onPointerUp={(event) => {
              if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
              const rect = event.currentTarget.getBoundingClientRect();
              if (event.clientY >= rect.top && event.clientY <= rect.bottom && event.clientX >= rect.left && event.clientX <= rect.right) {
                choose(hit(event).value, true);
              }
            }}
            onLostPointerCapture={restoreChecked}>
            <div className="thinking-track" data-empty={index < 0 || undefined} aria-hidden />
            {scale.map((level, i) => {
              const short = t(`${thinking}.short.${level}`);
              return (
                <button key={level} type="button" className="thinking-level" value={level} {...item(level, short)}
                  // Pointerup owns the gesture, even if a canceled touch synthesizes a click.
                  onClick={(event) => { if (event.detail === 0) choose(level); }}>
                  <span aria-hidden data-filled={i < index || undefined}>
                    <motion.i layoutId={animate ? level : undefined} transition={MOTION_SPRINGS.smooth} />
                  </span>
                  {short}
                </button>
              );
            })}
          </div>
        )}
        {scale.length > 0 && <div className="thinking-help">
          <BlurMorph contentKey={current ?? ""}>{help ? t(`${thinking}.help.${current ?? "auto"}`) : ""}</BlurMorph>
        </div>}
        {others.length > 0 && <div className="thinking-extras">
          {others.map((mode) => (
            <button key={mode ?? ""} type="button" {...item(mode)} onClick={() => choose(mode)}>
              {selected === mode && <Check className="size-3.5 shrink-0" aria-hidden />}
              {name(mode)}
            </button>
          ))}
        </div>}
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
