import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { useThreadVisibility } from "@/hooks/useThreadVisibility";
import { useVoiceRecorder, type VoiceRecorderErrorKey } from "@/hooks/useVoiceRecorder";
import { hasOpenDialogSurface } from "@/lib/dom-overlays";

const VOICE_SHORTCUT_CODE = "KeyD";
const VOICE_SHORTCUT_ARIA = "Control+Shift+D";
type VoiceShortcutPlatform = "apple" | "chromeos" | "linux" | "other" | "windows";

function isVoiceShortcutDown(event: KeyboardEvent): boolean {
  return (
    event.code === VOICE_SHORTCUT_CODE
    && event.ctrlKey
    && event.shiftKey
    && !event.altKey
    && !event.metaKey
  );
}

function isVoiceShortcutRelease(event: KeyboardEvent): boolean {
  return (
    event.code === VOICE_SHORTCUT_CODE
    || event.key === "Control"
    || event.key === "Shift"
  );
}

function getVoiceShortcutPlatform(): VoiceShortcutPlatform {
  if (typeof navigator === "undefined") return "other";
  const userAgentData = (navigator as Navigator & { userAgentData?: { platform?: string } })
    .userAgentData;
  const platform = [
    userAgentData?.platform,
    navigator.platform,
    navigator.userAgent,
  ].filter(Boolean).join(" ").toLowerCase();
  const isIpadPretendingToBeMac =
    navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  if (isIpadPretendingToBeMac || /mac|iphone|ipad|ipod/.test(platform)) return "apple";
  if (/win/.test(platform)) return "windows";
  if (/cros/.test(platform)) return "chromeos";
  if (/linux|x11|android/.test(platform)) return "linux";
  return "other";
}

function getVoiceShortcutLabel(): string {
  switch (getVoiceShortcutPlatform()) {
    case "apple":
      return "⌃⇧D";
    case "chromeos":
    case "linux":
    case "windows":
    case "other":
      return "Ctrl ⇧ D";
  }
}

function isElementHidden(el: Element | null): boolean {
  for (let node: Element | null = el; node; node = node.parentElement) {
    if (
      node.hasAttribute("hidden")
      || node.getAttribute("aria-hidden") === "true"
      || node.hasAttribute("inert")
      || node.classList.contains("hidden")
    ) {
      return true;
    }
  }
  return false;
}

function isInDialog(el: Element | null): boolean {
  for (let node: Element | null = el; node; node = node.parentElement) {
    const role = node.getAttribute("role");
    if (role === "dialog" || role === "alertdialog") return true;
  }
  return false;
}

function isActiveComposerContainer(el: Element | null): boolean {
  for (let node: Element | null = el; node; node = node.parentElement) {
    if (
      node.hasAttribute("data-active-composer")
      && node.getAttribute("data-active-composer") !== "false"
    ) {
      return true;
    }
  }
  return false;
}

function hasBlockingDialog(doc: Document, host: HTMLElement | null): boolean {
  if (host && isInDialog(host)) return false;
  if (hasOpenDialogSurface()) return true;
  for (const dialog of doc.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]')) {
    if (dialog.dataset.state !== "closed" && !isElementHidden(dialog)) return true;
  }
  return false;
}

function isActiveVoiceShortcutTarget(host: HTMLElement | null): boolean {
  if (!host) return !hasBlockingDialog(document, null);
  const doc = host.ownerDocument;
  if (!doc.contains(host) || isElementHidden(host)) return false;
  if (hasBlockingDialog(doc, host)) return false;
  const visibleComposers = Array.from(doc.querySelectorAll<HTMLElement>(".thread-composer-form"))
    .filter((form) => doc.contains(form) && !isElementHidden(form));
  if (visibleComposers.length <= 1) return true;
  const activeEl = doc.activeElement;
  if (activeEl && activeEl !== doc.body && activeEl !== doc.documentElement) {
    const focusedComposer = visibleComposers.find((form) => form.contains(activeEl));
    if (focusedComposer) return focusedComposer === host;
  }
  if (isActiveComposerContainer(host)) return true;
  if (visibleComposers.some(isActiveComposerContainer)) return false;
  return visibleComposers[0] === host;
}

type VoiceInputOptions = Pick<Parameters<typeof useVoiceRecorder>[0],
  "disabled" | "onTranscribeAudio" | "onTranscript" | "wantsWav"> & {
  hostRef?: RefObject<HTMLElement | null>;
  scopeKey?: string | null;
};

/** Owns press/shortcut recording and how the composer presents voice setup errors. */
export function useComposerVoiceInput({ disabled, hostRef, scopeKey, onTranscribeAudio, onTranscript, wantsWav }: VoiceInputOptions) {
  const { t } = useTranslation();
  const beginVoiceError = useToastAttempt(scopeKey ?? null);
  const threadVisible = useThreadVisibility();
  const [shortcutLabel] = useState(getVoiceShortcutLabel);
  const voiceShortcutDownRef = useRef(false);
  const setVoiceError = useCallback((key: VoiceRecorderErrorKey) => {
    beginVoiceError().show?.({ message: t(`thread.composer.voiceErrors.${key}`), tone: "error", dedupeKey: "voice-input" });
  }, [beginVoiceError, t]);
  const voiceRecorder = useVoiceRecorder({
    disabled,
    onError: setVoiceError,
    onTranscript,
    onTranscribeAudio,
    wantsWav,
  });
  const {
    beginShortcutHold,
    cancelRecording,
    endShortcutHold,
    state: voiceState,
  } = voiceRecorder;

  const previousScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (previousScopeRef.current === scopeKey) return;
    previousScopeRef.current = scopeKey;
    voiceShortcutDownRef.current = false;
    cancelRecording();
  }, [cancelRecording, scopeKey]);

  useEffect(() => {
    if (threadVisible) return;
    voiceShortcutDownRef.current = false;
    cancelRecording();
  }, [cancelRecording, threadVisible]);

  useEffect(() => {
    if (!onTranscribeAudio) return;

    function onKeyDown(event: KeyboardEvent): void {
      if (
        event.key === "Escape"
        && (voiceState !== "idle" || voiceShortcutDownRef.current)
      ) {
        if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || hasOpenDialogSurface()) return;
        event.preventDefault();
        voiceShortcutDownRef.current = false;
        cancelRecording();
        return;
      }
      if (
        !isVoiceShortcutDown(event)
        || event.defaultPrevented
        || event.repeat
        || voiceShortcutDownRef.current
        || disabled
        || !threadVisible
      ) return;
      if (!isActiveVoiceShortcutTarget(hostRef?.current ?? null)) return;
      event.preventDefault();
      voiceShortcutDownRef.current = true;
      beginShortcutHold();
    }

    function onKeyUp(event: KeyboardEvent): void {
      if (!voiceShortcutDownRef.current || !isVoiceShortcutRelease(event)) return;
      event.preventDefault();
      voiceShortcutDownRef.current = false;
      endShortcutHold();
    }

    function onWindowBlur(): void {
      if (!voiceShortcutDownRef.current) return;
      voiceShortcutDownRef.current = false;
      endShortcutHold();
    }

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [
    beginShortcutHold,
    cancelRecording,
    disabled,
    endShortcutHold,
    hostRef,
    onTranscribeAudio,
    threadVisible,
    voiceState,
  ]);

  return {
    recorder: voiceRecorder,
    shortcutLabel,
    shortcutAria: VOICE_SHORTCUT_ARIA,
    // Includes the interval while the shortcut is held and permission is still pending.
    canSendQueuedPrompt: () => voiceState === "idle" && !voiceShortcutDownRef.current,
  };
}
