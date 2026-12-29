import { useEffect, useRef, useState, type FocusEvent, type FormEvent } from "react";
import { createEditQueue, type SettingsDraft } from "@/application/settings/edit-queue";

const DISCARD_CONTROL_SELECTOR = "[data-discard-edit], [data-settings-reset]";

export function isDiscardControl(target: EventTarget | null) {
  return target instanceof Element && target.closest(DISCARD_CONTROL_SELECTOR) !== null;
}

function isDraftInput(target: EventTarget | null) {
  return target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLInputElement && !["checkbox", "radio", "button", "submit"].includes(target.type));
}

export function useEditCompletion(value: unknown, dirty: boolean, onSave: SettingsDraft["onSave"], enabled = true, identity = "") {
  const signature = JSON.stringify(value);
  const draft = { signature, dirty, enabled, onSave, identity };
  const [queue] = useState(() => createEditQueue(draft));
  queue.update(draft);
  const focused = useRef(false);
  const completed = useRef(false);
  const holdingDiscard = useRef(false);
  const previousIdentity = useRef(identity);
  useEffect(() => {
    if (previousIdentity.current !== identity) {
      previousIdentity.current = identity;
      focused.current = false;
      holdingDiscard.current = false;
      return;
    }
    if (holdingDiscard.current && !dirty) {
      holdingDiscard.current = false;
      focused.current = false;
    }
    if ((!focused.current || completed.current) && queue.needsCompletion()) void queue.save();
    completed.current = false;
  }, [signature, dirty, enabled, identity, queue]);
  useEffect(() => () => { void queue.commit(); }, [queue]);
  const hold = () => {
    focused.current = true;
    completed.current = false;
    holdingDiscard.current = false;
  };
  return {
    identity,
    commit: () => {
      focused.current = false;
      holdingDiscard.current = false;
      return queue.commit();
    },
    complete: () => { completed.current = true; },
    hold,
    reset: () => {
      focused.current = false;
      completed.current = false;
      holdingDiscard.current = false;
      queue.reset();
    },
    onChangeCapture: (event: FormEvent<HTMLElement>) => {
      if (isDraftInput(event.target)) hold();
      else completed.current = true;
    },
    needsCompletion: queue.needsCompletion,
    onFocusCapture: (event: FocusEvent<HTMLElement>) => {
      if (isDraftInput(event.target)) {
        focused.current = true;
        holdingDiscard.current = false;
      }
    },
    onBlurCapture: (event: FocusEvent<HTMLElement>) => {
      if (isDraftInput(event.target)) {
        if (isDiscardControl(event.relatedTarget)) {
          holdingDiscard.current = true;
          return;
        }
        holdingDiscard.current = false;
        focused.current = false;
        void queue.save();
        return;
      }
      if (holdingDiscard.current && isDiscardControl(event.target)
        && !isDraftInput(event.relatedTarget) && !isDiscardControl(event.relatedTarget)) {
        holdingDiscard.current = false;
        focused.current = false;
        void queue.save();
      }
    },
  };
}

export type EditCompletion = ReturnType<typeof useEditCompletion>;
