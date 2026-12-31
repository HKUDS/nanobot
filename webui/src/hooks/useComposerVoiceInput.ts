import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { useThreadVisibility } from "@/hooks/useThreadVisibility";
import { useVoiceRecorder, type VoiceRecorderErrorKey } from "@/hooks/useVoiceRecorder";
import { hasOpenDialogSurface } from "@/lib/dom-overlays";

const VOICE_SHORTCUT_CODE = "KeyD";
const DIALOG = '[role="dialog"], [role="alertdialog"]';

function getVoiceShortcutLabel(): string {
  if (typeof navigator !== "undefined") {
    const { userAgentData } = navigator as Navigator & { userAgentData?: { platform?: string } };
    const hints = [userAgentData?.platform, navigator.platform, navigator.userAgent];
    if (/mac|iphone|ipad|ipod/i.test(hints.join(" "))) return "⌃⇧D";
  }
  return "Ctrl ⇧ D";
}

function visible(el: Element) {
  return !el.closest('[hidden], [aria-hidden="true"], [inert], .hidden');
}

function activeContainer(el: Element) {
  return !!el.closest('[data-active-composer]:not([data-active-composer="false"])');
}

function isActiveVoiceShortcutTarget(host?: HTMLElement | null): boolean {
  const doc = host?.ownerDocument ?? document;
  if (host && (!doc.contains(host) || !visible(host))) return false;
  if (!host?.closest(DIALOG)) {
    if (hasOpenDialogSurface()) return false;
    for (const dialog of doc.querySelectorAll<HTMLElement>(DIALOG)) {
      if (dialog.dataset.state !== "closed" && visible(dialog)) return false;
    }
  }
  if (!host) return true;
  const forms = Array.from(doc.querySelectorAll(".thread-composer-form")).filter(visible);
  if (forms.length <= 1) return true;
  const focused = forms.find(form => form.contains(doc.activeElement));
  if (focused) return focused === host;
  return activeContainer(host) || (!forms.some(activeContainer) && forms[0] === host);
}

type VoiceInputOptions = Omit<Parameters<typeof useVoiceRecorder>[0], "onError"> & {
  hostRef?: RefObject<HTMLElement | null>;
  scopeKey?: string | null;
};

export function useComposerVoiceInput({ hostRef, scopeKey, ...options }: VoiceInputOptions) {
  const { t } = useTranslation();
  const beginVoiceError = useToastAttempt(scopeKey ?? null);
  const threadVisible = useThreadVisibility();
  const [shortcutLabel] = useState(getVoiceShortcutLabel);
  const shortcutDown = useRef(false);
  const onError = useCallback((key: VoiceRecorderErrorKey) => {
    beginVoiceError().show?.({ message: t(`thread.composer.voiceErrors.${key}`), tone: "error", dedupeKey: "voice-input" });
  }, [beginVoiceError, t]);
  const recorder = useVoiceRecorder({ ...options, onError });
  const { beginShortcutHold, cancelRecording, endShortcutHold, state } = recorder;
  const { disabled, onTranscribeAudio } = options;
  const cancel = useCallback(() => {
    shortcutDown.current = false;
    cancelRecording();
  }, [cancelRecording]);

  const previousScope = useRef(scopeKey);
  useEffect(() => {
    if (!threadVisible || previousScope.current !== scopeKey) cancel();
    previousScope.current = scopeKey;
  }, [cancel, scopeKey, threadVisible]);

  useEffect(() => {
    if (!onTranscribeAudio) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (event.key === "Escape" && (state !== "idle" || shortcutDown.current)) {
        if (event.isComposing || event.keyCode === 229 || hasOpenDialogSurface()) return;
        event.preventDefault();
        cancel();
        return;
      }
      if (event.code !== VOICE_SHORTCUT_CODE || !event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return;
      if (event.repeat || shortcutDown.current || disabled || !threadVisible || !isActiveVoiceShortcutTarget(hostRef?.current)) return;
      event.preventDefault();
      shortcutDown.current = true;
      beginShortcutHold();
    }

    function release(event: KeyboardEvent | FocusEvent) {
      if (!shortcutDown.current) return;
      if ("code" in event) {
        if (event.code !== VOICE_SHORTCUT_CODE && event.key !== "Control" && event.key !== "Shift") return;
        event.preventDefault();
      }
      shortcutDown.current = false;
      endShortcutHold();
    }

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", release);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", release);
      window.removeEventListener("blur", release);
    };
  }, [beginShortcutHold, cancel, disabled, endShortcutHold, hostRef, onTranscribeAudio, state, threadVisible]);

  return {
    recorder,
    shortcutLabel,
    shortcutAria: "Control+Shift+D",
    canSendQueuedPrompt: () => state === "idle" && !shortcutDown.current,
  };
}
